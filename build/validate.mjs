import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const execFileAsync = promisify(execFile);

const TARGET_OF_MIHOMO = {
  REJECT: 'reject',
  direct: 'direct',
  proxies: 'proxies',
  f1tv: 'f1tv',
  'ai-openai': 'ai-openai',
  'ai-claude': 'ai-claude',
  'ai-gemini': 'ai-gemini',
  'ai-copilot': 'ai-copilot',
};

/** url 扩展名 → 必需的 format：客户端按 format 解析内容，配错就是启动期报错或空规则 */
const SINGBOX_FORMAT_OF_EXT = { '.srs': 'binary', '.json': 'source' };
const MIHOMO_FORMAT_OF_EXT = { '.list': 'text', '.mrs': 'mrs' };

function extensionOf(url) {
  if (typeof url !== 'string' || url === '') return '';
  const path = url.split(/[?#]/)[0];
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot).toLowerCase();
}

function checkSingboxFormats(config) {
  const problems = [];
  for (const ruleSet of config.route?.rule_set ?? []) {
    const ext = extensionOf(ruleSet?.url);
    const want = SINGBOX_FORMAT_OF_EXT[ext];
    if (!want) {
      problems.push(`sing-box rule_set "${ruleSet?.tag}" 的 url 扩展名不支持: ${ruleSet?.url}（只允许 .srs / .json）`);
      continue;
    }
    // sing-box 允许省略 format（按 url 扩展名推断），所以只在显式给出时比对
    if (ruleSet.format !== undefined && ruleSet.format !== want) {
      problems.push(`sing-box rule_set "${ruleSet.tag}" 格式不匹配: url 为 ${ext} 时 format 必须是 ${want}，实际 ${ruleSet.format}`);
    }
  }
  return problems;
}

function checkMihomoFormats(config) {
  const problems = [];
  for (const [name, provider] of Object.entries(config['rule-providers'] ?? {})) {
    const ext = extensionOf(provider?.url);
    const want = MIHOMO_FORMAT_OF_EXT[ext];
    if (!want) {
      problems.push(`mihomo rule-provider "${name}" 的 url 扩展名不支持: ${provider?.url}（只允许 .list / .mrs）`);
      continue;
    }
    if (provider.format !== want) {
      problems.push(`mihomo rule-provider "${name}" 格式不匹配: url 为 ${ext} 时 format 必须是 ${want}，实际 ${provider.format}`);
    }
  }
  return problems;
}

/** 手工交叉检查 sing-box 的 tag 引用；check 本身不会发现所有运行时缺引用。 */
export function checkSingboxReferences(config) {
  const problems = [];
  const outbounds = config.outbounds ?? [];
  const ruleSets = config.route?.rule_set ?? [];
  const dnsServers = config.dns?.servers ?? [];
  const httpClients = config.http_clients ?? [];
  const outboundTags = new Set(outbounds.map((o) => o?.tag).filter(Boolean));
  const ruleSetTags = new Set(ruleSets.map((r) => r?.tag).filter(Boolean));
  const dnsTags = new Set(dnsServers.map((s) => s?.tag).filter(Boolean));
  const httpClientTags = new Set(httpClients.map((c) => c?.tag).filter(Boolean));

  const duplicates = (values) => [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];
  const reportDuplicates = (kind, values) => {
    for (const tag of duplicates(values)) problems.push(`sing-box ${kind} tag 重复: "${tag}"`);
  };
  const refs = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

  reportDuplicates('outbound', outbounds.map((o) => o?.tag).filter(Boolean));
  reportDuplicates('route.rule_set', ruleSets.map((r) => r?.tag).filter(Boolean));
  reportDuplicates('dns.server', dnsServers.map((s) => s?.tag).filter(Boolean));
  reportDuplicates('http_client', httpClients.map((c) => c?.tag).filter(Boolean));

  const missing = (kind, tag) => problems.push(`sing-box ${kind} 引用了不存在的 tag "${tag}"`);
  for (const outbound of outbounds) {
    for (const member of outbound.outbounds ?? []) {
      if (!outboundTags.has(member)) missing(`outbound "${outbound.tag}" 成员`, member);
    }
  }
  if (config.route?.final && !outboundTags.has(config.route.final)) missing('route.final', config.route.final);
  if (
    config.route?.default_domain_resolver &&
    !dnsTags.has(
      typeof config.route.default_domain_resolver === 'string'
        ? config.route.default_domain_resolver
        : config.route.default_domain_resolver.server,
    )
  ) {
    missing('route.default_domain_resolver', config.route.default_domain_resolver);
  }
  if (config.route?.default_http_client && !httpClientTags.has(config.route.default_http_client)) {
    missing('route.default_http_client', config.route.default_http_client);
  }
  for (const [i, rule] of (config.route?.rules ?? []).entries()) {
    for (const tag of refs(rule?.rule_set)) {
      if (!ruleSetTags.has(tag)) missing(`route.rules[${i}].rule_set`, tag);
    }
    if (rule?.outbound && !outboundTags.has(rule.outbound)) missing(`route.rules[${i}].outbound`, rule.outbound);
  }
  // 敏感服务只能落到专用选择器，不能自动跨区、静默直连或走通用代理组。
  const sensitive = new Map([
    ['ai-openai', 'ai-openai'],
    ['ai-claude', 'ai-claude'],
    ['ai-gemini', 'ai-gemini'],
    ['ai-copilot', 'ai-copilot'],
    ['f1tv', 'f1tv'],
  ]);
  for (const [i, rule] of (config.route?.rules ?? []).entries()) {
    const module = Array.isArray(rule?.rule_set) ? rule.rule_set[0] : rule?.rule_set;
    if (!sensitive.has(module)) continue;
    const expected = sensitive.get(module);
    if (rule.action !== 'route' || rule.outbound !== expected) {
      problems.push(`敏感模块 ${module} 必须路由到 ${expected} 选择器（实际 ${rule.outbound ?? rule.action}）`);
    }
  }
  if (config.dns?.final && !dnsTags.has(config.dns.final)) missing('dns.final', config.dns.final);
  for (const [i, server] of dnsServers.entries()) {
    const resolver =
      typeof server?.domain_resolver === 'string'
        ? server.domain_resolver
        : server?.domain_resolver?.server;
    if (resolver && !dnsTags.has(resolver)) {
      missing(`dns.servers[${i}].domain_resolver`, resolver);
    }
    if (server?.detour && !outboundTags.has(server.detour)) {
      missing(`dns.servers[${i}].detour`, server.detour);
    }
  }
  for (const [i, rule] of (config.dns?.rules ?? []).entries()) {
    for (const tag of refs(rule?.rule_set)) {
      if (!ruleSetTags.has(tag)) missing(`dns.rules[${i}].rule_set`, tag);
    }
    if (rule?.server && !dnsTags.has(rule.server)) missing(`dns.rules[${i}].server`, rule.server);
  }
  return problems;
}

/** 自适应双栈模板的结构性不变量：防止后续改动把地址门/连通性探针/防绕行约束删掉。 */
export function checkAdaptiveInvariants(config) {
  const problems = [];
  const dnsServers = config.dns?.servers ?? [];
  const dnsRules = config.dns?.rules ?? [];
  const routeRules = config.route?.rules ?? [];
  const walk = (value, visitor) => {
    if (Array.isArray(value)) {
      for (const item of value) walk(item, visitor);
      return;
    }
    if (!value || typeof value !== 'object') return;
    visitor(value);
    for (const child of Object.values(value)) walk(child, visitor);
  };
  const probe = dnsServers.find((s) => s?.tag === 'v6-probe');
  if (!probe) {
    problems.push('缺少 v6-probe DNS 服务器（IPv6 连通性探针）');
  } else {
    const resolver =
      typeof probe.domain_resolver === 'string'
        ? probe.domain_resolver
        : probe.domain_resolver?.server;
    const strategy = probe.domain_resolver?.strategy;
    if (probe.detour) problems.push('v6-probe 不能 detour 到代理，否则无法证明直连 IPv6 可用');
    if (!resolver) problems.push('v6-probe 缺少 domain_resolver（无法强制只解析 AAAA 并直连）');
    if (resolver && !dnsServers.some((s) => s?.tag === resolver)) {
      problems.push(`v6-probe 的 domain_resolver 指向不存在的 DNS 服务器 "${resolver}"`);
    }
    if (strategy !== 'ipv6_only') {
      problems.push('v6-probe 的 domain_resolver.strategy 必须是 ipv6_only');
    }
    if (resolver && resolver !== 'local-dns') {
      problems.push('v6-probe 的 domain_resolver 必须是直连的 local-dns，避免解析环路');
    }
  }

  let hasNoV6Gate = false;
  let hasProbeEval = false;
  let hasProbeFailureGate = false;
  for (const rule of dnsRules) {
    const json = JSON.stringify(rule);
    if (json.includes('"default_interface_address"') && json.includes('"query_type":["AAAA"]')) {
      if (json.includes('"invert":true') && rule.action === 'predefined' && rule.rcode === 'NOERROR') {
        hasNoV6Gate = true;
      }
    }
    if (rule.action === 'evaluate' && rule.server === 'v6-probe') {
      hasProbeEval = true;
      if (!rule.tag) problems.push('v6-probe evaluate 规则缺少 tag');
      if (rule.disable_cache !== true) {
        problems.push('v6-probe evaluate 必须 disable_cache，否则网络切换后会复用旧结论');
      }
    }
    if (json.includes('"match_response":"v6-answer"') && json.includes('"invert":true') && rule.action === 'predefined') {
      hasProbeFailureGate = true;
    }
  }
  if (!hasNoV6Gate) {
    problems.push('DNS 缺少“默认接口无公网 IPv6 时 AAAA 空答”的地址门');
  }
  if (!hasProbeEval) {
    problems.push('DNS 缺少“有公网 IPv6 地址时先跑 v6-probe”的 evaluate 规则');
  }
  if (!hasProbeFailureGate) {
    problems.push('DNS 缺少“v6-probe 无响应时 AAAA 空答”的兜底规则');
  }
  walk(dnsRules, (node) => {
    for (const cidr of node.default_interface_address ?? []) {
      if (cidr !== '2000::/3') {
        problems.push(`default_interface_address 只允许公网单播 2000::/3，实际出现 ${cidr}`);
      }
    }
  });

  const adaptiveRejects = routeRules.filter(
    (r) =>
      r?.type === 'logical' &&
      r.action === 'reject' &&
      Array.isArray(r.rules) &&
      r.rules.some((sub) => sub && 'default_interface_address' in sub) &&
      r.rules.some((sub) => sub && (sub.ip_version === 6 || sub.ip_cidr)),
  );
  if (adaptiveRejects.length < 2) {
    problems.push('路由缺少自适应 IPv6 兜底 reject 规则（前置 ip_version + resolve 后 ip_cidr）');
  }
  walk(routeRules, (node) => {
    for (const cidr of node.default_interface_address ?? []) {
      if (cidr !== '2000::/3') {
        problems.push(`路由 default_interface_address 只允许 2000::/3，实际出现 ${cidr}`);
      }
    }
  });
  if (config.route?.auto_detect_interface !== true) {
    problems.push('route.auto_detect_interface 必须为 true，避免出站被 TUN 接管或绕行');
  }
  if (config.experimental?.cache_file?.enabled !== true) {
    problems.push('experimental.cache_file 必须启用，保护 fake-ip/DNS/选择器状态');
  }
  const defaultResolver =
    typeof config.route?.default_domain_resolver === 'string'
      ? config.route.default_domain_resolver
      : config.route?.default_domain_resolver?.server;
  if (defaultResolver !== 'local-dns') {
    problems.push(`route.default_domain_resolver 必须是直连 local-dns，实际 ${defaultResolver}`);
  }
  const localDns = dnsServers.find((s) => s?.tag === 'local-dns');
  if (localDns?.detour) {
    problems.push('local-dns 不能 detour 到代理，否则节点域名解析会形成环路');
  }
  return problems;
}

function diffSequences(mihomoConfig, singboxConfig) {
  const problems = [];
  const a = (mihomoConfig.rules || [])
    .filter((r) => typeof r === 'string' && r.startsWith('RULE-SET,'))
    .map((r) => {
      const [, module, target] = r.split(',');
      return `${module}>${TARGET_OF_MIHOMO[target] ?? target}`;
    });
  const b = (singboxConfig.route?.rules || [])
    .filter((r) => r && r.rule_set)
    .map((r) => `${r.rule_set}>${r.action === 'reject' ? 'reject' : r.outbound}`);
  if (a.length !== b.length) {
    problems.push(`两端规则条数不一致: mihomo ${a.length} / sing-box ${b.length}`);
  }
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) problems.push(`第 ${i + 1} 条规则不一致: mihomo "${a[i]}" / sing-box "${b[i]}"`);
  }
  return problems;
}

async function compileAll(files) {
  const problems = [];
  const out = mkdtempSync(join(tmpdir(), 'ssc-srs-'));
  for (const file of files) {
    try {
      if (file.endsWith('.srs')) {
        await execFileAsync('sing-box', ['rule-set', 'decompile', file, '-o', join(out, 'x.json')]);
      } else {
        await execFileAsync('sing-box', ['rule-set', 'compile', file, '-o', join(out, 'x.srs')]);
      }
    } catch (err) {
      problems.push(`rule-set 校验失败 ${file}: ${(err.stderr || err.message || '').trim()}`);
    }
  }
  return problems;
}

async function checkTemplate(file) {
  try {
    await execFileAsync('sing-box', ['check', '-c', file]);
    return [];
  } catch (err) {
    return [`sing-box check 失败: ${(err.stderr || err.message || '').trim()}`];
  }
}

/**
 * 顺序不变量（与具体配置绑定的设计约束）：
 *  - proxy 必须排在 direct 之前：direct.txt 有裸 `cn` 通配，否则 proxy 里的 *.cn 域名会被吞成直连
 *  - 派生的 direct-pinned 必须同时排在 proxy 与 direct 之前，否则「重复项走直连」不成立
 *  - overrides 必须排第一：它是人工覆盖层，要压过所有上游规则集
 */
export function checkOrderInvariants(order, modules) {
  const problems = [];
  const idx = (name) => order.findIndex((e) => e.module === name);
  const targetOf = (name) => order.find((e) => e.module === name)?.target;

  if (idx('proxy') === -1 || idx('direct') === -1) {
    problems.push('order 必须同时包含 proxy 与 direct');
    return problems;
  }
  if (idx('proxy') > idx('direct')) {
    problems.push('proxy 必须排在 direct 之前（否则 proxy 里的 *.cn 域名会被 direct 的裸 cn 通配吞成直连）');
  }

  for (const [name, mod] of Object.entries(modules)) {
    if (!mod.derive) continue;
    const i = idx(name);
    if (i === -1) continue; // 未进 order 的模块由 loadOrder 的交叉校验报
    for (const dep of mod.derive.intersect) {
      if (idx(dep) === -1) {
        problems.push(`derive 模块 "${name}" 的来源 "${dep}" 不在 order 中`);
      } else if (i > idx(dep)) {
        problems.push(`derive 模块 "${name}" 必须排在其来源 "${dep}" 之前（否则来源先命中，派生失效）`);
      }
    }
  }

  if (idx('direct-pinned') !== -1 && targetOf('direct-pinned') !== 'direct') {
    problems.push('direct-pinned 的 target 必须是 direct');
  }
  if (idx('overrides') !== -1) {
    if (idx('overrides') !== 0) problems.push('overrides 必须是 order 的第一条');
    if (targetOf('overrides') !== 'proxies') problems.push('overrides 的 target 必须是 proxies');
  }
  for (const entry of order) {
    if (
      (['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot', 'f1tv'].includes(entry.target)) &&
      entry.allow_cross_region_fallback === true
    ) {
      problems.push(`${entry.module} 是敏感服务（${entry.target}），禁止自动跨区回退`);
    }
  }
  return problems;
}

/**
 * 校验 dist：语义 diff（两端规则序列）+ rule_set/rule-provider 的 url↔format 一致性
 * + sing-box rule-set 可编译 + 模板可启动。
 * skipBinaries=true 时跳过 sing-box 相关检查（单测用）。
 */
export async function validateDist({ distDir = 'dist', baseUrl, skipBinaries = false } = {}) {
  const dir = resolve(distDir);
  const problems = [];
  const mihomoFile = join(dir, 'mihomo/config.yaml');
  const singboxFile = join(dir, 'singbox/template.json');

  if (!existsSync(mihomoFile)) problems.push('缺少 mihomo/config.yaml');
  if (!existsSync(singboxFile)) problems.push('缺少 singbox/template.json');
  if (existsSync(mihomoFile) && existsSync(singboxFile)) {
    const mihomoConfig = parse(readFileSync(mihomoFile, 'utf8'));
    const singboxConfig = JSON.parse(readFileSync(singboxFile, 'utf8'));
    problems.push(...diffSequences(mihomoConfig, singboxConfig));
    problems.push(...checkSingboxFormats(singboxConfig));
    problems.push(...checkSingboxReferences(singboxConfig));
    if (existsSync(join(dir, 'build-info.json'))) {
      problems.push(...checkAdaptiveInvariants(singboxConfig));
    }
    problems.push(...checkMihomoFormats(mihomoConfig));
  }

  if (!skipBinaries) {
    const rulesDir = join(dir, 'singbox/rules');
    const ruleFiles = existsSync(rulesDir)
      ? readdirSync(rulesDir)
          .filter((f) => f.endsWith('.json') || f.endsWith('.srs'))
          .map((f) => join(rulesDir, f))
      : [];
    if (ruleFiles.length === 0) problems.push('singbox/rules 下没有产物');
    problems.push(...(await compileAll(ruleFiles)));
    if (existsSync(singboxFile)) problems.push(...(await checkTemplate(singboxFile)));
    if (existsSync(join(dir, 'scripts/singbox.js')) === false) problems.push('缺少 scripts/singbox.js');
    if (existsSync(join(dir, 'scripts/mihomo.js')) === false) problems.push('缺少 scripts/mihomo.js');
  }

  return { ok: problems.length === 0, problems };
}

/** CLI：node build/validate.mjs */
if (process.argv[1] && process.argv[1].endsWith('validate.mjs')) {
  const baseUrl = process.env.BASE_URL || 'https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist';
  const r = await validateDist({ distDir: 'dist', baseUrl });
  if (!r.ok) {
    for (const p of r.problems) console.error('✖', p);
    process.exitCode = 1;
  } else {
    console.log('✔ dist 校验通过');
  }
}
