// 生成物：由 build/emit-script.mjs 从 lib/grouping.mjs + config/regions.yaml 内联生成，勿手改。
// 用途：Sub-Store「文件 → 脚本操作」（普通 file + 远程模板）。
// 参数：#name=<订阅名|组合订阅名>&type=sub|col&noCache=true&redirect=1&ipv4=1
//   type     省略 = 单条订阅，col = 组合订阅
//   redirect 1 = 给 tun 入站补 auto_redirect（仅 Linux；Windows 上该字段会让配置直接 FAIL，默认不补）
//   ipv4     1 = 只跑 IPv4：tun 去掉 v6 地址、fakeip 去掉 inet6_range、dns.strategy 改 ipv4_only，
//              并把原本送往 fakeip 的 AAAA 改为明确空答
// 注意：本文件靠顶层 await 完成工作（Sub-Store 会把脚本内联进 async 函数体），
//      不要包成 (async () => { ... })() 悬浮 Promise，否则 $content 会在赋值前被读取。
const REGIONS = __REGIONS_JSON__;
const REGION_EXCLUDE = __REGION_EXCLUDE__;

__GROUPING_SRC__

const { name, type, redirect, ipv4 } = $arguments || {};
if (!name) throw new Error('脚本参数缺少 name（订阅名或组合订阅名）');
const sourceType = /^(col|collection)/i.test(type || '') ? 'collection' : 'subscription';

const config = JSON.parse($files[0]);

// auto_redirect 仅 Linux 支持：显式传 redirect=1 才注入，避免 Windows 客户端整份配置加载失败
if (/^(1|true|yes|on)$/i.test(redirect || '')) {
  for (const inbound of config.inbounds || []) {
    if (inbound.type === 'tun' && inbound.auto_route) {
      inbound.auto_redirect = true;
    }
  }
}

// ipv4=1：整份配置只跑 IPv4（网络无可用 IPv6 时，留着 v6 地址只会多出一次不可达尝试）
if (/^(1|true|yes|on)$/i.test(ipv4 || '')) {
  for (const inbound of config.inbounds || []) {
    if (inbound.type !== 'tun') continue;
    if (Array.isArray(inbound.address)) {
      inbound.address = inbound.address.filter((a) => !String(a).includes(':'));
    }
    delete inbound.inet6_address;
    delete inbound.inet6_route_address;
  }
  if (config.dns) {
    config.dns.strategy = 'ipv4_only';
    for (const server of config.dns.servers || []) {
      if (server.type === 'fakeip') delete server.inet6_range;
    }
    if (Array.isArray(config.dns.rules)) {
      const rules = [];
      for (const rule of config.dns.rules) {
        if (
          rule &&
          rule.server === 'fakeip' &&
          Array.isArray(rule.query_type) &&
          rule.query_type.includes('AAAA')
        ) {
          const aaaaRule = {
            ...rule,
            query_type: ['AAAA'],
            action: 'predefined',
            rcode: 'NOERROR',
          };
          delete aaaaRule.server;
          rules.push(aaaaRule);
          const remaining = rule.query_type.filter((type) => type !== 'AAAA');
          if (remaining.length > 0) rules.push({ ...rule, query_type: remaining });
        } else {
          rules.push(rule);
        }
      }
      config.dns.rules = rules;
    }
  }
}
const artifact = await produceArtifact({
  type: sourceType,
  name,
  platform: 'sing-box',
  produceType: 'internal',
});
// internal 约定是数组；也兼容 { outbounds, endpoints } 形态
const nodes = Array.isArray(artifact)
  ? artifact
  : artifact && Array.isArray(artifact.outbounds)
    ? artifact.outbounds
    : [];

const tags = nodes.filter((n) => n && n.tag).map((n) => n.tag);
const defs = buildGroupDefs({
  names: tags,
  regions: REGIONS,
  style: 'singbox',
  regionExclude: REGION_EXCLUDE,
});
const groupTags = ['proxies', 'direct', 'f1tv', 'final'];

const regionOutbounds = defs
  .filter((d) => d.type === 'urltest')
  .map((d) => ({
    type: 'urltest',
    tag: d.name,
    outbounds: d.members,
    url: d.url,
    interval: d.interval + 's',
    tolerance: d.tolerance,
  }));

const selectOutbounds = defs
  .filter((d) => d.type === 'select')
  .map((d) => {
    const out = {
      type: 'selector',
      tag: d.name,
      outbounds: d.members,
      interrupt_exist_connections: true,
    };
    if (d.default) out.default = d.default;
    return out;
  });

// 顺序 = 客户端显示顺序：节点 → 四个 select（proxies/f1tv/direct/final）→ 地区组 → 其余静态 outbound
config.outbounds = [
  ...nodes,
  ...selectOutbounds,
  ...regionOutbounds,
  ...config.outbounds.filter((o) => groupTags.indexOf(o.tag) === -1),
];

// 剔除「目标版本不认的 TLS 字段」：sing-box 1.14 及以前没有 certificate_sha256 /
// client_certificate_sha256（1.15 才加），而机场的 hysteria2 订阅常带 pinSHA256，
// Sub-Store 会把它透传成 tls.certificate_sha256 —— 客户端导入时报
// `decode config: outbounds[N].tls.certificate_sha256: json: unknown field`
const UNSUPPORTED_TLS_FIELDS = ['certificate_sha256', 'client_certificate_sha256'];
(function stripUnsupportedTls(node) {
  if (Array.isArray(node)) {
    for (const item of node) stripUnsupportedTls(item);
    return;
  }
  if (!node || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'tls' && value && typeof value === 'object') {
      for (const field of UNSUPPORTED_TLS_FIELDS) delete value[field];
    } else {
      stripUnsupportedTls(value);
    }
  }
})(config);

$content = JSON.stringify(config, null, 2);
