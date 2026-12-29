import { mergeOrder } from './merge-order.mjs';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { geoipSrs } from './upstream.mjs';

const TPL = 'templates/singbox.json.tpl';

const LOCAL_DNS = 'local-dns';
/** 国内第二路 DNS（DNSPod DoH）：与阿里云竞速，任一台慢/挂掉都会被绕过 */
const LOCAL_DNS_2 = 'local-dns-2';
/** 仅绑定 IPv6 的 DoH 探针：必须真的完成一次 IPv6 往返，才认定 IPv6 可用 */
const V6_PROBE_DNS = 'v6-probe';
/** 只有公网单播地址才算可用 IPv6；链路本地 fe80::/10、ULA fc00::/7、TUN 的 fdfe::/16 都不匹配 */
const GLOBAL_IPV6_PREFIX = '2000::/3';
const V6_ANSWER = 'v6-answer';
/** 兜底等待时间：地址黑洞时不能让 AAAA 把首包拖太久 */
const V6_PROBE_TIMEOUT = '1s';
const REMOTE_DNS = 'remote-dns';
/** 境外第二路 DNS（Google TLS），与 Cloudflare 竞速 */
const REMOTE_DNS_2 = 'remote-dns-2';
const FAKEIP_DNS = 'fakeip';
/** 远端 evaluate 的响应标签，供后面的 match_response / respond 引用 */
const REMOTE_ANSWER = 'remote-answer';
const REMOTE_ANSWER_2 = 'remote-answer-2';
/** 本地 DNS 的 evaluate 超时：超时就当本地没答上来，直接走远端 */
const LOCAL_EVAL_TIMEOUT = '2s';
/** direct 域名的主 DNS 超时：正常 20~50ms 就回，1s 还没答说明这台有问题，直接换备用 */
const DIRECT_EVAL_TIMEOUT = '1s';
const LAN_SUFFIXES = ['.lan', '.local', '.direct', '.localhost'];
/** NTP 白名单：用后缀匹配（domain_keyword ["time"] 会误伤 timesofindia 之类） */
const NTP_HOSTS = [
  'time.windows.com',
  'time.apple.com',
  'time.nist.gov',
  'pool.ntp.org',
  'ntp.aliyun.com',
  'ntp.tencent.com',
];

/** order 里 target=direct 的 IP 规则集（lancidr / cncidr），用于判断本地 DNS 答的是不是国内 IP */
export function domesticIpModules({ order, modules }) {
  return order
    .filter(({ module, behavior, target }) => target === 'direct' && (behavior ?? modules[module].behavior) === 'ipcidr')
    .map(({ module }) => module);
}

const dnsRuleSetTag = (module, mod) => (mod.dnsDomain ? `${module}-dns` : module);

function directDnsRules(ruleSet) {
  // 先问阿里，超时就换 DNSPod：两台不能同时 evaluate——匿名 evaluate 的结果会被后一条覆盖
  // （启动日志会告警 “evaluated response is overwritten”），只能串成“主 + 兜底”链
  return [
    { rule_set: [ruleSet], action: 'evaluate', server: LOCAL_DNS, timeout: DIRECT_EVAL_TIMEOUT },
    { rule_set: [ruleSet], match_response: true, action: 'respond' },
    { rule_set: [ruleSet], action: 'route', server: LOCAL_DNS_2 },
  ];
}

/**
 * DNS 分流规则（顺序即语义）：
 *   1. 内网域名 → 本地（即使公网只有 IPv4，局域网 IPv6 仍由本地 DNS 决定）
 *   2. AAAA 自适应门：默认接口没有公网 IPv6 地址时直接空答；有地址时还必须用
 *      ipv6_only 的 v6-probe 完成一次真实往返，探针超时/失败同样空答（地址存在 ≠ 有连通性）。
 *      这样纯 IPv4 网络不会拿到无用 AAAA / FakeIP v6，网络切换后每次查询都会重新判断。
 *   3. NTP → 本地
 *   4. 域名类模块严格跟随 order.yaml：direct → 本地真实解析（含 AAAA 与 HTTPS/SVCB）；
 *      代理域名 A → fakeip，AAAA 和 HTTPS/SVCB → 空答。
 *   5. 未被域名模块命中的 AAAA 和 HTTPS/SVCB 空回答，避免 CDN hints 绕过后续 fakeip 分流。
 *   6. 其余查询类型（TXT/SRV 等）→ 本地：跨洋问没有意义
 *   7. 未命中任何域名表的 A：本地 + 境外两路并发（evaluate 不阻塞），
 *      本地答案是 CN/内网 IP 就 race 抢先用（快），否则等远端那份（准）
 */
export function buildDnsRules({ order, modules }) {
  return dnsRulesForGroups(mergeOrder(order, modules), modules);
}

function dnsRulesForGroups(order, modules) {
  const domainOrder = order.filter(({ members }) => {
    const mod = modules[members[0]];
    return mod.behavior === 'domain' || mod.dnsDomain;
  });

  const rules = [
    { domain_suffix: ['et.net'], action: 'route', server: 'easytier-dns' },
    { domain_suffix: LAN_SUFFIXES, action: 'route', server: LOCAL_DNS },
    {
      type: 'logical',
      mode: 'and',
      rules: [
        { query_type: ['AAAA'] },
        { default_interface_address: [GLOBAL_IPV6_PREFIX], invert: true },
      ],
      action: 'predefined',
      rcode: 'NOERROR',
    },
    {
      type: 'logical',
      mode: 'and',
      rules: [
        { query_type: ['AAAA'] },
        { default_interface_address: [GLOBAL_IPV6_PREFIX] },
      ],
      action: 'evaluate',
      server: V6_PROBE_DNS,
      tag: V6_ANSWER,
      timeout: V6_PROBE_TIMEOUT,
      disable_cache: true,
    },
    {
      type: 'logical',
      mode: 'and',
      rules: [
        { query_type: ['AAAA'] },
        // 必须带一个条件项：只有响应缺失时 invert 才返回 true；响应存在时 Match 才会正常求值并取反
        { match_response: V6_ANSWER, query_type: ['AAAA'], invert: true },
      ],
      action: 'predefined',
      rcode: 'NOERROR',
    },
    { domain_suffix: NTP_HOSTS, action: 'route', server: LOCAL_DNS },
  ];

  domainOrder.forEach(({ module, target, members }) => {
    const mod = modules[members[0]];
    const ruleSet = dnsRuleSetTag(module, mod);
    if (target === 'direct') {
      rules.push(...directDnsRules(ruleSet));
      return;
    }
    // AI 组与 proxies/f1tv 一样由出口侧解析，避免本地 DNS 污染；选择器切到 DIRECT 只改出口，
    // 不改 DNS 类别（与 f1tv 一致）。
    rules.push({
      rule_set: [ruleSet],
      query_type: ['A'],
      action: 'route',
      server: FAKEIP_DNS,
    });
    rules.push({ rule_set: [ruleSet], query_type: ['AAAA', 'HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' });
  });

  // 到这里还没命中的 HTTPS/SVCB 才清空；直连域名规则已在前方按真实类型处理。
  rules.push({ query_type: ['AAAA', 'HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' });

  rules.push({ query_type: ['A', 'AAAA'], invert: true, action: 'route', server: LOCAL_DNS });

  // 未命中任何域名表：两条查询并行发出（evaluate 本身不阻塞规则匹配）
  // 本地那条给 2s 超时：它是“快”的那一路，拖长了只会把后面等它的远端答案一起拖下去
  rules.push(
    { action: 'evaluate', server: LOCAL_DNS, timeout: LOCAL_EVAL_TIMEOUT },
    { action: 'evaluate', server: REMOTE_DNS, tag: REMOTE_ANSWER },
    { action: 'evaluate', server: REMOTE_DNS_2, tag: REMOTE_ANSWER_2 },
  );
  const domesticIps = domesticIpModules({ order });
  if (domesticIps.length > 0) {
    rules.push({ match_response: true, race: true, rule_set: domesticIps, action: 'respond' });
  }
  rules.push({ match_response: REMOTE_ANSWER, action: 'respond' });
  rules.push({ match_response: REMOTE_ANSWER_2, action: 'respond' });

  return rules;
}

/**
 * 纯 IPv4 网络不进 IPv6 出站：默认接口没有公网 IPv6 地址时 reject IPv6。
 *  - 前置规则匹配原始目标地址（IPv6 字面量/缓存 FakeIP v6）；
 *  - resolve 之后的规则用 ip_cidr ::/0 匹配解析出来的 IPv6 地址。
 */
export function adaptiveIpv6RejectRule(condition) {
  return {
    type: 'logical',
    mode: 'and',
    rules: [
      condition,
      { default_interface_address: [GLOBAL_IPV6_PREFIX], invert: true },
    ],
    action: 'reject',
  };
}

/** 只做模板替换与自检；策略组由 Sub-Store 脚本在运行时重建。 */
export function renderSingbox({
  regions,
  order,
  modules,
  baseUrl,
  rootDir = process.cwd(),
  format = 'binary',
  ext = 'srs',
}) {
  order = mergeOrder(order, modules);
  const tpl = readFileSync(resolve(rootDir, TPL), 'utf8');

  const ruleSet = order.map(({ module, members }) => {
    const mod = modules[members[0]];
    if (mod.kind === 'remote') {
      // 官方预编译产物：sing-box 用 .srs
      return {
        type: 'remote',
        tag: module,
        format: 'binary',
        url: geoipSrs(mod.category),
      };
    }
    return {
      type: 'remote',
      tag: module,
      format,
      url: `${baseUrl}/singbox/rules/${module}.${ext}`,
    };
  });
  for (const { module } of order) {
    if (!modules[module]?.dnsDomain) continue;
    ruleSet.push({
      type: 'remote',
      tag: `${module}-dns`,
      format,
      url: `${baseUrl}/singbox/rules/${module}-dns.${ext}`,
    });
  }

  // 配置级前置动作（不随 order 变化）：
  //   sniff      → 从连接里识别域名/协议
  //   hijack-dns → 把发往 53 端口的 DNS 拉进 sing-box 自己的 DNS
  const rules = [
    { action: 'sniff' },
    { action: 'hijack-dns', protocol: 'dns' },
    adaptiveIpv6RejectRule({ ip_version: 6 }),
    { domain_suffix: NTP_HOSTS, network: 'udp', port: 123, action: 'route', outbound: 'direct' },
  ];
  let resolveInserted = false;
  for (const { module, target, behavior } of order) {
    // 域名类规则靠域名匹配即可；IP 类规则必须先把域名解析成真实 IP，
    // 否则 fakeip 模式下目标地址是 198.18.x，geoip 规则永远不命中
    if (!resolveInserted && behavior === 'ipcidr') {
      rules.push({ action: 'resolve' });
      rules.push(adaptiveIpv6RejectRule({ ip_cidr: ['::/0'] }));
      resolveInserted = true;
    }
    rules.push(
      target === 'reject'
        ? { rule_set: module, action: 'reject' }
        : { rule_set: module, action: 'route', outbound: target },
    );
  }

  const body = tpl
    .replace('{{RULE_SET}}', JSON.stringify(ruleSet))
    .replace('{{DNS_RULES}}', JSON.stringify(dnsRulesForGroups(order, modules)))
    .replace('{{RULES}}', JSON.stringify(rules));

  let config;
  try {
    config = JSON.parse(body);
  } catch (err) {
    throw new Error(`sing-box 模板渲染后不是合法 JSON: ${err.message}`);
  }
  return JSON.stringify(config, null, 2) + '\n';
}
