import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAll } from '../build/load.mjs';
import { renderSingbox, buildDnsRules } from '../build/render-singbox.mjs';

const BASE = 'https://base/dist';
const render = () => JSON.parse(renderSingbox({ ...loadAll(), baseUrl: BASE }));

test('输出是合法 JSON 且顶层必备键齐全', () => {
  const c = render();
  for (const k of ['log', 'dns', 'inbounds', 'outbounds', 'route', 'experimental', 'http_clients']) {
    assert.ok(k in c, k);
  }
});

test('rule_set 按 order 顺序，并为 classical 模块追加纯域名 DNS 视图', () => {
  const c = render();
  const order = loadAll().order.map(({ module }) => module);
  assert.deepEqual(
    c.route.rule_set.map((r) => r.tag),
    [...order, 'f1tv-dns', 'microsoft-dns', 'steam-dns'],
  );
  assert.equal(c.route.rule_set.length, order.length + 3);
  assert.equal(c.route.rule_set[0].url, `${BASE}/singbox/rules/overrides.srs`);
  assert.equal(c.route.rule_set.at(-3).url, `${BASE}/singbox/rules/f1tv-dns.srs`);
  assert.equal(c.route.rule_set.at(-2).url, `${BASE}/singbox/rules/microsoft-dns.srs`);
  assert.equal(c.route.rule_set.at(-1).url, `${BASE}/singbox/rules/steam-dns.srs`);
  assert.equal(c.route.rule_set[0].format, 'binary');
  assert.equal(c.route.rule_set[0].update_interval, '1d');
});

test('route 规则与 order 一致', () => {
  const c = render();
  // 配置级前置动作：sniff + hijack-dns，否则 fakeip 下 IP 规则无从匹配
  assert.deepEqual(c.route.rules[0], { action: 'sniff' });
  assert.deepEqual(c.route.rules[1], { action: 'hijack-dns', protocol: 'dns' });
  assert.deepEqual(c.route.rules[2], {
    type: 'logical',
    mode: 'and',
    rules: [
      { ip_version: 6 },
      { default_interface_address: ['2000::/3'], invert: true },
    ],
    action: 'reject',
  });
  assert.deepEqual(c.route.rules[3], {
    domain_suffix: [
      'time.windows.com',
      'time.apple.com',
      'time.nist.gov',
      'pool.ntp.org',
      'ntp.aliyun.com',
      'ntp.tencent.com',
    ],
    network: 'udp',
    port: 123,
    action: 'route',
    outbound: 'direct',
  });
  assert.deepEqual(
    c.route.rules[3].domain_suffix,
    c.dns.rules.find((r) => r.domain_suffix?.includes('time.windows.com')).domain_suffix,
  );
  // 第一条 ipcidr 模块前必须自动插入 resolve，否则目标是 fakeip，geoip 规则永不命中
  const idxResolve = c.route.rules.findIndex((r) => r.action === 'resolve');
  const idxFirstIp = c.route.rules.findIndex((r) => r.rule_set === 'lancidr');
  // resolve 之后还要再拦一次解析出来的 IPv6 地址
  assert.deepEqual(c.route.rules[idxResolve + 1], {
    type: 'logical',
    mode: 'and',
    rules: [
      { ip_cidr: ['::/0'] },
      { default_interface_address: ['2000::/3'], invert: true },
    ],
    action: 'reject',
  });
  // 所有域名类规则必须都在 resolve 之前（否则每条连接都要强制解析）
  for (const tag of ['google', 'gfw', 'direct', 'proxy']) {
    assert.ok(c.route.rules.findIndex((r) => r.rule_set === tag) < idxResolve, tag + ' 应在 resolve 之前');
  }


  const routeRules = c.route.rules.filter((r) => r.rule_set);
  assert.equal(routeRules.length, loadAll().order.length);
  assert.deepEqual(routeRules[0], { rule_set: 'overrides', action: 'route', outbound: 'proxies' });
  assert.deepEqual(routeRules[1], { rule_set: 'subscription', action: 'route', outbound: 'proxies' });
  assert.deepEqual(routeRules[2], { rule_set: 'ai-openai', action: 'route', outbound: 'ai-openai' });
  assert.deepEqual(routeRules[3], { rule_set: 'ai-claude', action: 'route', outbound: 'ai-claude' });
  assert.deepEqual(routeRules[4], { rule_set: 'ai-gemini', action: 'route', outbound: 'ai-gemini' });
  assert.deepEqual(routeRules[5], { rule_set: 'ai-copilot', action: 'route', outbound: 'ai-copilot' });
  assert.deepEqual(routeRules[6], { rule_set: 'ai-cn', action: 'route', outbound: 'direct' });
  // proxy 在 direct 之前：靠顺序而非域名例外清单解决 *.cn 误判
  const idxProxy = routeRules.findIndex((r) => r.rule_set === 'proxy');
  const idxDirect = routeRules.findIndex((r) => r.rule_set === 'direct');
  assert.ok(idxProxy > -1 && idxProxy < idxDirect, 'proxy 必须在 direct 之前');
  // direct-pinned 在 proxy 之前，且在 resolve 之前
  const idxPinned = routeRules.findIndex((r) => r.rule_set === 'direct-pinned');
  assert.ok(idxPinned > -1 && idxPinned < idxProxy);
  assert.ok(routeRules.findIndex((r) => r.rule_set === 'direct-pinned') < idxResolve);
  assert.equal(
    c.route.rules.filter((r) => r.action === 'reject').length,
    2,
    '只允许两条自适应 IPv6 兜底 reject，不含广告拦截',
  );
  assert.deepEqual(
    routeRules.find((r) => r.rule_set === 'gfw'),
    { rule_set: 'gfw', action: 'route', outbound: 'proxies' },
  );
});

test('NTP 直连只覆盖共用名单的 UDP/123，不扩大成其他端口或纯 IP', () => {
  const c = render();
  const ntp = c.route.rules.filter((r) => r.port === 123);
  assert.equal(ntp.length, 1, '只应有一条 NTP 端口规则');
  const dnsNtp = c.dns.rules.find((r) => r.domain_suffix?.includes('time.windows.com'));
  assert.deepEqual(ntp[0], {
    domain_suffix: dnsNtp.domain_suffix,
    network: 'udp',
    port: 123,
    action: 'route',
    outbound: 'direct',
  });
  assert.equal('ip_cidr' in ntp[0], false, '纯 IP 校时无法命中域名规则');
  assert.equal('ip_is_private' in ntp[0], false);
});

test('1.14 约束：显式 http client、无 independent_cache、无 AAAA reject', () => {
  const c = render();
  assert.equal(c.route.default_http_client, 'direct-download');
  assert.ok(Array.isArray(c.http_clients) && c.http_clients.length === 1);
  assert.ok(!('independent_cache' in c.dns));
  assert.ok(!JSON.stringify(c.dns.rules).includes('"reject"'), 'DNS 空答不能用 reject');
  // NTP 白名单要用后缀，不能是 domain_keyword ["time","ntp"]（会误伤 timesofindia 之类）
  assert.ok(!JSON.stringify(c.dns.rules).includes('"domain_keyword"'));
  assert.equal(c.experimental.cache_file.store_dns, true);
  assert.equal(c.dns.strategy, 'prefer_ipv4');
});

test('自适应 AAAA 门：无公网 IPv6 空答；有地址时先做只走 IPv6 的真实连通性探针', () => {
  const c = render();
  const rules = c.dns.rules;
  // 内网域名保留本地优先，不因公网无 v6 被误伤
  assert.deepEqual(rules[0], {
    domain_suffix: ['.lan', '.local', '.direct', '.localhost'],
    action: 'route',
    server: 'local-dns',
  });
  assert.deepEqual(rules[1], {
    type: 'logical',
    mode: 'and',
    rules: [
      { query_type: ['AAAA'] },
      { default_interface_address: ['2000::/3'], invert: true },
    ],
    action: 'predefined',
    rcode: 'NOERROR',
  });
  assert.deepEqual(rules[2], {
    type: 'logical',
    mode: 'and',
    rules: [
      { query_type: ['AAAA'] },
      { default_interface_address: ['2000::/3'] },
    ],
    action: 'evaluate',
    server: 'v6-probe',
    tag: 'v6-answer',
    timeout: '1s',
    disable_cache: true,
  });
  assert.deepEqual(rules[3], {
    type: 'logical',
    mode: 'and',
    rules: [
      { query_type: ['AAAA'] },
      { match_response: 'v6-answer', query_type: ['AAAA'], invert: true },
    ],
    action: 'predefined',
    rcode: 'NOERROR',
  });
  // 链路本地 fe80::/10、ULA fc00::/7（含 TUN 的 fdfe::/16）都不能算公网 IPv6
  const seen = JSON.stringify(rules);
  const prefixes = [...seen.matchAll(/"default_interface_address":\["([^"]+)"\]/g)].map((m) => m[1]);
  assert.ok(prefixes.length >= 2);
  assert.ok(prefixes.every((cidr) => cidr === '2000::/3'));
  const probe = c.dns.servers.find((s) => s.tag === 'v6-probe');
  assert.equal(probe.type, 'https');
  assert.equal(probe.server, 'dns.alidns.com');
  assert.equal(probe.detour, undefined, '探针必须直连，不能绕代理');
  assert.deepEqual(probe.domain_resolver, { server: 'local-dns', strategy: 'ipv6_only' });
  assert.equal(c.dns.strategy, 'prefer_ipv4');
});

test('tun 双栈 + fakeip 含 v6 段 + final=final', () => {
  const c = render();
  assert.deepEqual(c.inbounds[0].address, ['10.66.0.1/30', 'fdfe:dcba:9876::1/126']);
  const fakeip = c.dns.servers.find((s) => s.type === 'fakeip');
  assert.equal(fakeip.inet6_range, 'fc00::/18');
  assert.equal(c.route.final, 'final');
});

test('不再使用 1.15 将弃置的 tun.stack', () => {
  const tun = render().inbounds.find((i) => i.type === 'tun');
  assert.ok(!('stack' in tun), 'stack 在 1.15 弃用、1.17 移除，删掉即用新栈');
});

test('DNS 域名分派跟随 route，代理模块不会越过后面的 direct 规则', () => {
  const c = render();
  const rules = c.dns.rules;
  const find = (m) => rules.filter((r) => r.rule_set?.includes(m));

  const direct = find('direct');
  assert.equal(direct[0].action, 'evaluate', '国内域名先问阿里 DNS');
  assert.equal(direct[0].server, 'local-dns');
  assert.equal(direct[0].timeout, '1s', '1s 没答就换备用，不要拖');
  assert.deepEqual(direct[1], { rule_set: ['direct'], match_response: true, action: 'respond' });
  assert.equal(direct[2].server, 'local-dns-2', '阿里没答时换 DNSPod');
  assert.equal(direct[2].action, 'route');
  // 两台国内 DNS 不能同时匿名 evaluate：结果会被后一条覆盖（sing-box 启动会告警）
  assert.ok(!direct.some((r) => r.action === 'evaluate' && r.server === 'local-dns-2'));

  const sequence = [
    'overrides',
    'subscription',
    'selfhost',
    'private',
    'f1tv-dns',
    'microsoft-dns',
    'apple',
    'icloud',
    'steam-dns',
    'google',
    'gfw',
    'direct-pinned',
    'proxy',
    'direct',
  ];
  let previous = -1;
  for (const module of sequence) {
    const index = rules.findIndex((r) => r.rule_set?.[0] === module);
    assert.ok(index > previous, `${module} 的 DNS 规则必须按 route 顺序递增`);
    previous = index;
  }

  // 所有代理域名模块都走 A+AAAA fakeip；无可用 IPv6 时由最前面的自适应门拦截。
  for (const module of ['overrides', 'subscription', 'gfw', 'proxy', 'google']) {
    const list = find(module);
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].query_type, ['A', 'AAAA']);
    assert.equal(list[0].server, 'fakeip');
  }

  const gfw = find('gfw');
  assert.deepEqual(gfw, [
    { rule_set: ['gfw'], query_type: ['A', 'AAAA'], action: 'route', server: 'fakeip' },
  ]);
  const gfwIndex = rules.indexOf(gfw[0]);
  const directPinnedIndex = rules.findIndex((r) => r.rule_set?.[0] === 'direct-pinned');
  const proxyIndex = rules.findIndex((r) => r.rule_set?.[0] === 'proxy' && r.action === 'route');
  const directIndex = rules.findIndex((r) => r.rule_set?.[0] === 'direct');
  assert.ok(gfwIndex < directPinnedIndex && directPinnedIndex < proxyIndex && proxyIndex < directIndex);

  // classical 直连模块只用纯域名投影进入 DNS，route 仍引用原始混合规则集。
  for (const module of ['microsoft', 'steam']) {
    const dns = find(`${module}-dns`);
    assert.deepEqual(dns[0], {
      rule_set: [`${module}-dns`],
      action: 'evaluate',
      server: 'local-dns',
      timeout: '1s',
    });
    assert.ok(c.route.rules.some((r) => r.rule_set === module && r.outbound === 'direct'));
  }
  assert.ok(rules.some((r) => r.rule_set?.includes('f1tv-dns')), 'F1TV 应有独立 DNS 视图');
  assert.equal(rules.some((r) => r.rule_set?.includes('proxy-apps')), false, '纯进程规则不能进入 DNS');

  // 非 A/AAAA（TXT/SRV 等）走本地 DNS，不跨洋去问
  const rest = rules.find(
    (r) => !r.rule_set && Array.isArray(r.query_type) && r.query_type.join(',') === 'A,AAAA' && r.invert === true,
  );
  assert.deepEqual(rest, { query_type: ['A', 'AAAA'], invert: true, action: 'route', server: 'local-dns' });
  assert.equal(c.dns.final, 'local-dns');
  assert.equal(c.dns.strategy, 'prefer_ipv4');
  assert.equal(c.dns.timeout, '5s');
  assert.equal(c.dns.optimistic, true);
  assert.equal(c.dns.cache_capacity, 8192);
});

test('DNS 域名分派保留关键命中：代理 .cn 走 fakeip，direct-pinned 与 Microsoft/Steam 走本地', () => {
  const c = render();
  const rules = c.dns.rules;
  const first = (module) => rules.find((r) => r.rule_set?.[0] === module);

  for (const module of ['proxy', 'google', 'gfw']) {
    const rule = first(module);
    assert.equal(rule.server, 'fakeip', `${module} 的 A 必须先于 direct 的裸 cn 通配`);
    assert.deepEqual(rule.query_type, ['A', 'AAAA']);
  }
  for (const module of ['direct-pinned', 'direct', 'microsoft-dns', 'steam-dns']) {
    const rule = first(module);
    assert.equal(rule.action, 'evaluate');
    assert.equal(rule.server, 'local-dns');
  }
  const index = (module) => rules.indexOf(first(module));
  assert.ok(index('direct-pinned') < index('proxy'), 'direct-pinned 必须先于 proxy');
  assert.ok(index('proxy') < index('direct'), 'proxy 必须先于 direct');
  assert.ok(index('microsoft-dns') < index('direct'), 'Microsoft 的 DNS 视图必须先于 direct');
  assert.ok(index('steam-dns') < index('direct'), 'Steam 的 DNS 视图必须先于 direct');
  assert.equal(rules.some((r) => r.rule_set?.includes('proxy-apps')), false, '进程规则不能进入 DNS');
});

test('DNS 未命中域名的 HTTPS/SVCB 空回答，直连域名仍先走本地真实解析', () => {
  const c = render();
  const rules = c.dns.rules;
  const https = rules.find(
    (r) => !r.rule_set && Array.isArray(r.query_type) && r.query_type.includes('SVCB'),
  );
  assert.deepEqual(https, { query_type: ['HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' });
  // 必须用 predefined(NOERROR)，不能用 reject：reject 默认回 REFUSED，且 50 次/30s 后退化成 drop
  assert.ok(!JSON.stringify(rules).includes('"reject"'), 'reject 会 REFUSED/丢包，不能用');
  const direct = rules.findIndex((r) => r.rule_set?.[0] === 'direct' && r.action === 'evaluate');
  assert.ok(direct < rules.indexOf(https), '直连域名的 HTTPS/SVCB 仍由本地解析');
  assert.equal('query_type' in rules[direct], false, '直连 DNS 规则不限制查询类型');
});

test('DNS 未命中域名：本地 + 境外两路并发 evaluate + race 抢先采用国内答案', () => {
  const c = render();
  const rules = c.dns.rules;
  // 只看“未命中任何域名表”那三条匿名 evaluate（不带 rule_set 的尾部）
  const tail = rules.filter(
    (r) =>
      !r.rule_set &&
      !r.domain_suffix &&
      r.server !== 'v6-probe' &&
      r.action === 'evaluate',
  );
  const idxLocal = rules.indexOf(tail[0]);
  const idxRemote = rules.indexOf(tail.find((r) => r.server === 'remote-dns'));
  const idxRemote2 = rules.indexOf(tail.find((r) => r.server === 'remote-dns-2'));
  assert.ok(idxLocal > 0 && idxRemote === idxLocal + 1 && idxRemote2 === idxRemote + 1, '三条查询必须在任何 race 规则之前发出，才能并行');
  assert.equal(rules[idxLocal].timeout, '2s', '本地那路给 2s 超时，别把远端答案一起拖死');
  assert.equal(rules[idxRemote].tag, 'remote-answer');
  assert.equal(rules[idxRemote2].tag, 'remote-answer-2');

  const idxRace = rules.findIndex((r) => r.race === true);
  assert.ok(idxRace > idxRemote);
  assert.deepEqual(rules[idxRace], {
    match_response: true,
    race: true,
    rule_set: ['selfhost-ip', 'lancidr', 'cncidr'],
    action: 'respond',
  });
  // race 与非 race 规则不能写在同一条上（sing-box 会拒绝启动）
  assert.equal(rules.filter((r) => r.race === true).length, 1);
  for (const r of rules.filter((x) => x.race === true)) assert.ok(!r.speculative);

  const idxFallback = rules.findIndex((r) => r.match_response === 'remote-answer');
  assert.deepEqual(rules[idxFallback], { match_response: 'remote-answer', action: 'respond' });
  assert.ok(!('race' in rules[idxFallback]), '远端那条不标 race，等本地 race 判完才生效');
  assert.deepEqual(rules[idxFallback + 1], { match_response: 'remote-answer-2', action: 'respond' });
});

test('F1TV 纯域名视图走代理 FakeIP 策略，且不受选择器当前值影响', () => {
  const c = render();
  const f1 = c.dns.rules.filter((r) => r.rule_set?.includes('f1tv-dns'));
  assert.deepEqual(f1, [
    { rule_set: ['f1tv-dns'], query_type: ['A', 'AAAA'], action: 'route', server: 'fakeip' },
  ]);
  const selector = c.outbounds.find((o) => o.tag === 'f1tv');
  assert.equal(selector.type, 'selector');
  assert.deepEqual(selector.outbounds, ['DIRECT']);
  assert.ok(
    c.route.rules.some(
      (r) => r.rule_set === 'f1tv' && r.action === 'route' && r.outbound === 'f1tv',
    ),
    '路由仍按顺序进入 f1tv 选择器；选择器切到 DIRECT 只改变出口，不改 DNS 类别',
  );
  assert.equal(c.route.rules.some((r) => r.rule_set === 'f1tv-dns'), false);
});

test('模板里的 selector 都带 interrupt_exist_connections', () => {
  const c = render();
  const selectors = c.outbounds.filter((o) => o.type === 'selector');
  assert.ok(selectors.length >= 4);
  assert.ok(selectors.every((s) => s.interrupt_exist_connections === true));
});

test('http_clients 不能 detour 到空 direct outbound（运行时才会报错）', () => {
  const c = render();
  const client = c.http_clients[0];
  assert.equal(client.tag, 'direct-download');
  assert.equal(
    'detour' in client,
    false,
    'sing-box 会报 "detour to an empty direct outbound makes no sense"，应省略 detour',
  );
});

test('直连域名（selfhost）保留全部查询类型，且排在 HTTPS/SVCB 空答之前', () => {
  const rules = buildDnsRules(loadAll());
  const iSelfhost = rules.findIndex((r) => r.rule_set?.[0] === 'selfhost');
  const iHttps = rules.findIndex(
    (r) =>
      !r.rule_set &&
      r.action === 'predefined' &&
      r.rcode === 'NOERROR' &&
      r.query_type?.includes('SVCB'),
  );
  assert.ok(iSelfhost >= 0, 'selfhost 应出现在 DNS 规则里');
  assert.ok(iHttps > iSelfhost, `selfhost(${iSelfhost}) 必须在 HTTPS/SVCB 清空(${iHttps}) 之前`);
  assert.equal('query_type' in rules[iSelfhost], false);
});

test('selfhost-ip（自有服务器 IPv6 段）是 ipcidr 模块且排在 lancidr 之前', () => {
  const { order, modules } = loadAll();
  assert.equal(modules['selfhost-ip']?.behavior, 'ipcidr');
  const idx = order.findIndex(({ module }) => module === 'selfhost-ip');
  const iLan = order.findIndex(({ module }) => module === 'lancidr');
  assert.ok(idx >= 0 && idx < iLan, 'selfhost-ip 应排在 IP 类兜底之前');
});
