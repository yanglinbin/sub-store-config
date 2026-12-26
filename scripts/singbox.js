// 生成物：由 build/emit-script.mjs 从 lib/grouping.mjs + config/regions.yaml 内联生成，勿手改。
// 用途：Sub-Store「文件 → 脚本操作」（普通 file + 远程模板）。
// 参数：#name=<订阅名|组合订阅名>&type=sub|col&noCache=true&redirect=1&ipv4=1
//   type     省略 = 单条订阅，col = 组合订阅
//   redirect 1 = 给 tun 入站补 auto_redirect（仅 Linux；Windows 上该字段会让配置直接 FAIL，默认不补）
//   ipv4     1 = 旧版强制 IPv4 兼容入口（保留给 singbox-ipv4 / singbox-server-ipv4）：
//              tun 去掉 v6 地址、fakeip 去掉 inet6_range、dns.strategy 改 ipv4_only、
//              所有 AAAA 空答、IPv6 路由直接 reject。不传则使用模板里的自适应双栈逻辑。
// 注意：本文件靠顶层 await 完成工作（Sub-Store 会把脚本内联进 async 函数体），
//      不要包成 (async () => { ... })() 悬浮 Promise，否则 $content 会在赋值前被读取。
const REGIONS = [
  {
    "name": "香港",
    "flag": "🇭🇰",
    "keywords": [
      "香港",
      "hk",
      "hongkong",
      "hong kong"
    ]
  },
  {
    "name": "台湾",
    "flag": "🇹🇼",
    "keywords": [
      "台湾",
      "台灣",
      "tw",
      "taiwan"
    ]
  },
  {
    "name": "日本",
    "flag": "🇯🇵",
    "keywords": [
      "日本",
      "jp",
      "japan",
      "tokyo"
    ]
  },
  {
    "name": "美国",
    "flag": "🇺🇸",
    "keywords": [
      "美国",
      "美國",
      "us",
      "usa",
      "america",
      "united states"
    ]
  },
  {
    "name": "新加坡",
    "flag": "🇸🇬",
    "keywords": [
      "新加坡",
      "sg",
      "singapore"
    ]
  }
];
const REGION_EXCLUDE = "下载专用|x0\\.01";
const URLTEST = {"interval":180,"tolerance":80,"idle_timeout":900,"interrupt_exist_connections":false,"url":"http://connectivitycheck.gstatic.com/generate_204"};

/** 纯函数：地区识别 + 策略组成员计算（两端共享，由 build/emit-script.mjs 内联进脚本） */

const DIRECT = 'DIRECT';
const SELECT_GROUPS = ['proxies', 'f1tv', 'ai', 'direct', 'final'];
const URLTEST_URL = 'http://connectivitycheck.gstatic.com/generate_204';
const URLTEST_INTERVAL = 180;
const URLTEST_TOLERANCE = 80;
const URLTEST_IDLE_TIMEOUT = 900;
const URLTEST_INTERRUPT_EXIST_CONNECTIONS = false;

/** 命中地区：先比 flag 是否出现在名字里，再按 keywords 顺序；多个命中取 regions 顺序第一个。 */
function detectRegion(name, regions) {
  if (typeof name !== 'string' || name === '') return null;
  const lower = name.toLowerCase();
  for (const region of regions) {
    if (region.flag && name.includes(region.flag)) return region.name;
  }
  // 短关键词（us/hk/de/my...）必须按"词"匹配，否则 Australia→us、Economy→my
  const tokens = lower.split(/[^a-z]+/).filter(Boolean);
  for (const region of regions) {
    for (const keyword of region.keywords) {
      const kw = String(keyword).toLowerCase();
      if (kw.length <= 3 && /^[a-z]+$/.test(kw)) {
        if (tokens.indexOf(kw) !== -1) return region.name;
        continue;
      }
      if (lower.includes(kw)) return region.name;
    }
  }
  return null;
}

/** 按地区分组，保持输入顺序；未命中的进 unmatched。 */
function groupNodes(names, regions) {
  const byRegion = {};
  const unmatched = [];
  for (const name of names) {
    const region = detectRegion(name, regions);
    if (region === null) {
      unmatched.push(name);
      continue;
    }
    if (!byRegion[region]) byRegion[region] = [];
    byRegion[region].push(name);
  }
  return { byRegion, unmatched };
}

/**
 * 生成策略组定义。顺序固定：direct、f1tv、final、proxies、各地区组。
 * DIRECT 位置：direct/final 首位（即默认项）；proxies/f1tv 末位。地区组不含 DIRECT。
 */
function buildGroupDefs({
  names,
  regions,
  style,
  regionExclude,
  urlTest = {},
  aiGroup = false,
}) {
  if (style !== 'singbox' && style !== 'mihomo') throw new Error(`style 非法: ${style}`);
  const urlTestUrl = urlTest.url ?? URLTEST_URL;
  const urlTestInterval = urlTest.interval ?? URLTEST_INTERVAL;
  const urlTestTolerance = urlTest.tolerance ?? URLTEST_TOLERANCE;
  const urlTestIdleTimeout = urlTest.idle_timeout ?? URLTEST_IDLE_TIMEOUT;
  const urlTestInterrupt = urlTest.interrupt_exist_connections ?? URLTEST_INTERRUPT_EXIST_CONNECTIONS;
  // regionExclude：只从"地区组"里剔除（下载专用 / 低倍率节点），它们仍留在 proxies 组
  const excludeRe =
    regionExclude instanceof RegExp
      ? regionExclude
      : regionExclude
        ? new RegExp(regionExclude)
        : null;
  const forRegions = excludeRe ? names.filter((n) => !excludeRe.test(n)) : names;
  const { byRegion } = groupNodes(forRegions, regions);
  const regionNames = regions.filter((r) => byRegion[r.name]?.length).map((r) => r.name);
  const us = regionNames.includes('美国') ? ['美国'] : [];

  const proxies = {
    name: 'proxies',
    type: 'select',
    members: [...regionNames, ...names, DIRECT],
    default: regionNames[0] ?? DIRECT,
  };
  const f1tv = {
    name: 'f1tv',
    type: 'select',
    members: [...us, ...regionNames.filter((r) => r !== '美国'), 'proxies', DIRECT],
    default: us[0] ?? 'proxies',
  };
  const direct = {
    name: 'direct',
    type: 'select',
    members: [DIRECT, ...regionNames, 'proxies'],
    default: DIRECT,
  };
  const aiPriority = ['美国', '新加坡', '日本'];
  const aiAvailable = aiPriority.filter((region) => regionNames.includes(region));
  const aiOther = regionNames.filter((region) => !aiPriority.includes(region));
  const ai = aiGroup
    ? {
        name: 'ai',
        type: 'select',
        // 只引用真实存在的地区组；缺组时过滤掉，避免悬空 tag。
        // 全缺时默认 proxies；DIRECT 只放末位供手动选择，避免静默直连。
        members: [...aiAvailable, ...aiOther, 'proxies', DIRECT],
        default: aiAvailable[0] ?? 'proxies',
      }
    : null;
  // final = 未命中任何规则时的兜底：默认直连（用户指定），仍可手选 proxies / 具体地区
  // mihomo 没有 default 字段，默认项 = 成员首项，所以 DIRECT 必须排第一；sing-box 用显式 default
  const final = {
    name: 'final',
    type: 'select',
    members: [DIRECT, 'proxies', ...regionNames],
    default: DIRECT,
  };

  // 顺序即客户端里的显示顺序：proxies → f1tv → ai（可选）→ direct → final → 各地区组
  const defs = ai ? [proxies, f1tv, ai, direct, final] : [proxies, f1tv, direct, final];

  for (const regionName of regionNames) {
    defs.push({
      name: regionName,
      type: 'urltest',
      members: [...byRegion[regionName]],
      url: urlTestUrl,
      interval: urlTestInterval,
      tolerance: urlTestTolerance,
      idle_timeout: urlTestIdleTimeout,
      interrupt_exist_connections: urlTestInterrupt,
    });
  }
  return defs;
}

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

// ipv4=1：旧版强制 IPv4 兼容入口。默认（不传 ipv4）走模板里的自适应双栈：
// 地址门 + v6-probe 连通性探针决定 AAAA/FakeIP v6，网络切换后由 sing-box 重新判断。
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
    config.dns.servers = (config.dns.servers || []).filter((server) => server.tag !== 'v6-probe');
    for (const server of config.dns.servers) {
      if (server.type === 'fakeip') delete server.inet6_range;
    }
    if (Array.isArray(config.dns.rules)) {
      const rules = [];
      for (const rule of config.dns.rules) {
        if (!rule) {
          rules.push(rule);
          continue;
        }
        const ruleJson = JSON.stringify(rule);
        if (ruleJson.includes('default_interface_address') || ruleJson.includes('v6-answer')) continue;
        if (
          Array.isArray(rule.query_type) &&
          rule.query_type.length === 1 &&
          rule.query_type[0] === 'AAAA'
        ) {
          continue;
        }
        if (
          rule.server === 'fakeip' &&
          Array.isArray(rule.query_type) &&
          rule.query_type.includes('AAAA')
        ) {
          const remaining = rule.query_type.filter((type) => type !== 'AAAA');
          if (remaining.length > 0) rules.push({ ...rule, query_type: remaining });
          continue;
        }
        rules.push(rule);
      }
      config.dns.rules = [
        { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
        ...rules,
      ];
    }
  }
  if (Array.isArray(config.route && config.route.rules)) {
    config.route.rules = config.route.rules.map((rule) => {
      if (
        !rule ||
        rule.action !== 'reject' ||
        rule.type !== 'logical' ||
        !Array.isArray(rule.rules) ||
        !rule.rules.some((sub) => sub && 'default_interface_address' in sub)
      ) {
        return rule;
      }
      const condition = rule.rules.find((sub) => sub && !('default_interface_address' in sub));
      return condition ? { ...condition, action: 'reject' } : rule;
    });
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
  urlTest: URLTEST,
  aiGroup: true,
});
const groupTags = ['proxies', 'direct', 'f1tv', 'final', 'ai'];

const regionOutbounds = defs
  .filter((d) => d.type === 'urltest')
  .map((d) => ({
    type: 'urltest',
    tag: d.name,
    outbounds: d.members,
    url: d.url,
    interval: d.interval + 's',
    tolerance: d.tolerance,
    idle_timeout: d.idle_timeout + 's',
    interrupt_exist_connections: d.interrupt_exist_connections,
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

// 顺序 = 客户端显示顺序：节点 → select（proxies/f1tv/ai/direct/final）→ 地区组 → 其余静态 outbound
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
