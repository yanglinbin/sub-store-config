import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { emitScripts } from '../build/emit-script.mjs';

const outDir = mkdtempSync(join(tmpdir(), 'ssc-scripts-'));
const template = JSON.stringify(
  {
    inbounds: [],
    route: { rules: [], rule_set: [] },
    experimental: {},
    outbounds: [
      { type: 'selector', tag: 'proxies', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'direct', outbounds: ['DIRECT'] },
      { type: 'selector', tag: 'f1tv', outbounds: ['DIRECT'] },
      { type: 'selector', tag: 'final', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'direct', tag: 'DIRECT' },
    ],
  },
  null,
  2,
);

async function runSingbox(proxies, args = { name: 'kitty' }) {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const ctx = {
    $arguments: args,
    $files: [template],
    $content: null,
    produceArtifact: async () => proxies,
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  return JSON.parse(ctx.$content);
}

test('singbox 脚本注入节点、生成地区组与五个组', async () => {
  const cfg = await runSingbox([
    { type: 'vless', tag: '🇭🇰Hong Kong 03' },
    { type: 'vless', tag: '🇺🇸United States 01' },
  ]);
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
  assert.equal(byTag['香港'].type, 'urltest');
  assert.deepEqual(byTag['香港'].outbounds, ['🇭🇰Hong Kong 03']);
  assert.deepEqual(byTag.proxies.outbounds.slice(0, 2), ['香港', '美国']);
  // 组在 outbounds 里的顺序 = 客户端里的显示顺序：proxies → f1tv → direct → final → 地区组
  const groupOrder = cfg.outbounds
    .filter((o) => o.type === 'selector' || o.type === 'urltest')
    .map((o) => o.tag);
  assert.deepEqual(groupOrder, [
    'proxies',
    'f1tv',
    'ai',
    'direct',
    'final',
    '香港',
    '美国',
  ]);
  assert.equal(byTag.proxies.default, '香港');
  assert.equal(byTag.ai.default, '美国');
  assert.deepEqual(byTag.ai.outbounds.slice(0, 3), ['美国', '香港', 'proxies']);
  assert.equal(byTag.direct.outbounds[0], 'DIRECT');
  assert.ok(byTag.proxies.outbounds.includes('🇭🇰Hong Kong 03'));
  assert.equal(byTag.final.outbounds[0], 'DIRECT');
});

test('订阅为空时仍产出可启动配置', async () => {
  const cfg = await runSingbox([]);
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
  for (const t of ['proxies', 'direct', 'f1tv', 'final']) {
    assert.ok(byTag[t].outbounds.length > 0, t);
  }
  assert.ok(cfg.outbounds.some((o) => o.type === 'direct' && o.tag === 'DIRECT'));
});

test('mihomo 脚本按 config.proxies 重建 proxy-groups', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'mihomo.js'), 'utf8');
  const ctx = { $arguments: { name: 'kitty' }, console };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  const out = ctx.main({
    proxies: [{ name: '🇭🇰Hong Kong 03', type: 'ss' }],
    'proxy-groups': [],
  });
  const byName = Object.fromEntries(out['proxy-groups'].map((g) => [g.name, g]));
  assert.equal(byName.final.proxies[0], 'DIRECT');
  assert.equal(byName.proxies.proxies.at(-1), 'DIRECT');
  assert.ok(byName.proxies.proxies.includes('🇭🇰Hong Kong 03'));
  // mihomo 的自动测速组类型叫 url-test（带连字符），sing-box 才叫 urltest
  assert.equal(byName['香港'].type, 'url-test');
  assert.equal(byName['香港'].url, 'http://connectivitycheck.gstatic.com/generate_204');
  assert.equal(byName['香港'].interval, 180);
  assert.equal(byName['香港'].lazy, true);
  assert.equal(byName['香港'].tolerance, 80);
});

async function runSingboxWith(produceArtifact) {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const ctx = { $arguments: { name: 'kitty' }, $files: [template], $content: null, produceArtifact, console };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  return JSON.parse(ctx.$content);
}

test('produceArtifact 在宏任务里 resolve 时也等得到（不能是悬浮 Promise）', async () => {
  const cfg = await runSingboxWith(
    () =>
      new Promise((resolve) =>
        setTimeout(() => resolve([{ type: 'vless', tag: '🇭🇰Hong Kong 03' }]), 5),
      ),
  );
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
  assert.ok(byTag.proxies.outbounds.includes('🇭🇰Hong Kong 03'));
});

test('produceArtifact 返回 {outbounds:[...]} 形态时也能用', async () => {
  const cfg = await runSingboxWith(async () => ({
    outbounds: [{ type: 'vless', tag: '🇺🇸United States 01' }],
    endpoints: [],
  }));
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
  assert.ok(byTag.proxies.outbounds.includes('🇺🇸United States 01'));
});

test('脚本产出的配置能被 sing-box 接受，且成员顺序符合规范', async () => {
  const { writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');

  const cfg = await runSingbox([
    { type: 'vless', tag: '🇭🇰Hong Kong 03' },
    { type: 'vless', tag: '🇺🇸United States 01' },
    { type: 'vless', tag: '🇯🇵Japan 01' },
  ]);
  const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));

  assert.equal(byTag.final.outbounds[0], 'DIRECT');
  assert.equal(byTag.final.default, 'DIRECT');
  assert.equal(byTag.direct.outbounds[0], 'DIRECT');
  assert.equal(byTag.f1tv.outbounds[0], '美国');
  assert.equal(byTag.f1tv.outbounds.at(-1), 'DIRECT');
  assert.equal(byTag.proxies.outbounds.at(-1), 'DIRECT');
  assert.deepEqual(byTag.proxies.outbounds.slice(0, 3), ['香港', '日本', '美国']);

  const file = join(outDir, 'e2e.json');
  writeFileSync(file, JSON.stringify(cfg));
  let hasSingBox = true;
  try {
    execFileSync('sing-box', ['version'], { stdio: 'ignore' });
  } catch {
    hasSingBox = false;
  }
  if (hasSingBox) execFileSync('sing-box', ['check', '-c', file], { stdio: 'pipe' });
});

test('生成脚本里的 $ 序列不被替换语义破坏', async () => {
  const { readFileSync } = await import('node:fs');
  const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'ssc-dollar-'));
  mkdirSync(dir, { recursive: true });
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir: dir });
  const code = readFileSync(join(dir, 'singbox.js'), 'utf8');
  assert.ok(code.includes('buildGroupDefs'), '源码必须完整内联');
  assert.ok(code.includes('const REGIONS ='));
  assert.ok(!code.includes('__GROUPING_SRC__'));
  void execFileSync;
  void writeFileSync;
});

test('脚本生成的 selector 也带 interrupt_exist_connections', async () => {
  const cfg = await runSingbox([{ type: 'vless', tag: '🇭🇰Hong Kong 03' }]);
  const selectors = cfg.outbounds.filter((o) => o.type === 'selector');
  assert.ok(selectors.every((s) => s.interrupt_exist_connections === true));
});

test('sing-box 地区 urltest 使用 180s/80ms/15m，且默认不打断已有连接', async () => {
  const cfg = await runSingbox([{ type: 'vless', tag: '🇭🇰Hong Kong 03' }]);
  const hk = cfg.outbounds.find((o) => o.type === 'urltest' && o.tag === '香港');
  assert.equal(hk.interval, '180s');
  assert.equal(hk.tolerance, 80);
  assert.equal(hk.idle_timeout, '900s');
  assert.equal(hk.interrupt_exist_connections, false);
});

test('AI selector 按美国→新加坡→日本选首个有节点的地区，缺组不产生悬空引用', async () => {
  const cases = [
    {
      names: ['🇺🇸US 01', '🇸🇬SG 01', '🇯🇵JP 01'],
      default: '美国',
      priority: ['美国', '新加坡', '日本'],
    },
    { names: ['🇸🇬SG 01', '🇯🇵JP 01'], default: '新加坡', priority: ['新加坡', '日本'] },
    { names: ['🇯🇵JP 01'], default: '日本', priority: ['日本'] },
    { names: ['🇺🇸US 01'], default: '美国', priority: ['美国'] },
    { names: ['🇭🇰HK 01'], default: 'proxies', priority: [] },
  ];
  for (const c of cases) {
    const cfg = await runSingbox(c.names.map((tag) => ({ type: 'vless', tag })));
    const byTag = Object.fromEntries(cfg.outbounds.map((o) => [o.tag, o]));
    const ai = byTag.ai;
    assert.equal(ai.default, c.default, c.names.join(','));
    assert.deepEqual(ai.outbounds.slice(0, c.priority.length), c.priority);
    assert.equal(ai.outbounds.includes('美国'), c.priority.includes('美国'));
    assert.equal(ai.outbounds.includes('新加坡'), c.priority.includes('新加坡'));
    assert.equal(ai.outbounds.includes('日本'), c.priority.includes('日本'));
    assert.equal(ai.outbounds.at(-2), 'proxies');
    assert.equal(ai.outbounds.at(-1), 'DIRECT');
    const tags = new Set(cfg.outbounds.map((o) => o.tag));
    for (const member of ai.outbounds) assert.ok(tags.has(member), `${member} 不应悬空`);
  }
});

test('支持从组合订阅取节点（#type=col）', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const calls = [];
  const ctx = {
    $arguments: { name: 'air', type: 'col' },
    $files: [template],
    $content: null,
    produceArtifact: async (opts) => {
      calls.push(opts);
      return [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }];
    },
    console: undefined,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {
${code}
})()`, ctx);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].type, 'collection');
  assert.equal(calls[0].name, 'air');
  assert.ok(JSON.parse(ctx.$content).outbounds.some((o) => o.tag === '香港'));
});

test('默认仍按单条订阅取节点', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const calls = [];
  const ctx = {
    $arguments: { name: 'kitty' },
    $files: [template],
    $content: null,
    produceArtifact: async (opts) => {
      calls.push(opts);
      return [];
    },
    console: undefined,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {
${code}
})()`, ctx);
  assert.equal(calls[0].type, 'subscription');
});

test('默认不注入 auto_redirect（Windows 会 FATAL）', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const tpl = JSON.parse(template);
  tpl.inbounds = [{ type: 'tun', tag: 'tun-in', auto_route: true, address: ['10.66.0.1/30'] }];
  const ctx = {
    $arguments: { name: 'default' },
    $files: [JSON.stringify(tpl)],
    $content: null,
    produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {
${code}
})()`, ctx);
  assert.equal('auto_redirect' in JSON.parse(ctx.$content).inbounds[0], false);
});

test('redirect=1 时给 tun 注入 auto_redirect', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const tpl = JSON.parse(template);
  tpl.inbounds = [{ type: 'tun', tag: 'tun-in', auto_route: true, address: ['10.66.0.1/30'] }];
  const ctx = {
    $arguments: { name: 'default', redirect: '1' },
    $files: [JSON.stringify(tpl)],
    $content: null,
    produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  const out = JSON.parse(ctx.$content);
  assert.equal(out.inbounds[0].auto_redirect, true);
});

test('默认保留 IPv6（tun 双栈 + fakeip inet6_range）', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const tpl = JSON.parse(template);
  tpl.inbounds = [{ type: 'tun', tag: 'tun-in', auto_route: true, address: ['10.66.0.1/30', 'fdfe:dcba:9876::1/126'] }];
  tpl.dns = {
    servers: [{ type: 'fakeip', tag: 'fakeip', inet4_range: '198.18.0.0/15', inet6_range: 'fc00::/18' }],
    strategy: 'prefer_ipv4',
  };
  const ctx = {
    $arguments: { name: 'default' },
    $files: [JSON.stringify(tpl)],
    $content: null,
    produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  const out = JSON.parse(ctx.$content);
  assert.equal(out.inbounds[0].address.length, 2);
  assert.equal(out.dns.strategy, 'prefer_ipv4');
  assert.equal(out.dns.servers[0].inet6_range, 'fc00::/18');
});

test('ipv4=1 时只保留 IPv4：tun 去 v6 地址、fakeip 去 inet6_range、strategy=ipv4_only', async () => {
  await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
  const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
  const tpl = JSON.parse(template);
  tpl.inbounds = [
    { type: 'tun', tag: 'tun-in', auto_route: true, address: ['10.66.0.1/30', 'fdfe:dcba:9876::1/126'] },
    { type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 7890 },
  ];
  tpl.dns = {
    servers: [
      { type: 'https', tag: 'local-dns', server: '223.5.5.5', path: '/dns-query' },
      { type: 'fakeip', tag: 'fakeip', inet4_range: '198.18.0.0/15', inet6_range: 'fc00::/18' },
    ],
    strategy: 'prefer_ipv4',
  };
  const ctx = {
    $arguments: { name: 'default', redirect: '1', ipv4: '1' },
    $files: [JSON.stringify(tpl)],
    $content: null,
    produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
  const out = JSON.parse(ctx.$content);
  assert.deepEqual(out.inbounds[0].address, ['10.66.0.1/30']);
  assert.equal(out.inbounds[0].auto_redirect, true, 'redirect 与 ipv4 可叠加');
  assert.equal('mixed-in' in out.inbounds[1], false);
  assert.equal(out.inbounds[1].type, 'mixed');
  assert.equal(out.dns.strategy, 'ipv4_only');
  assert.equal('inet6_range' in out.dns.servers[1], false);
  assert.equal(out.dns.servers[0].server, '223.5.5.5');
});

test('ipv4=1 旧入口：顶部统一 AAAA 空答，fakeip 只留 A；默认路径保持模板原样', async () => {
  const tpl = JSON.parse(template);
  tpl.dns = {
    servers: [
      { type: 'https', tag: 'local-dns', server: '223.5.5.5', path: '/dns-query' },
      { type: 'fakeip', tag: 'fakeip', inet4_range: '198.18.0.0/15', inet6_range: 'fc00::/18' },
    ],
    rules: [
      { rule_set: ['overrides'], query_type: ['A', 'AAAA'], action: 'route', server: 'fakeip' },
      { rule_set: ['selfhost'], action: 'evaluate', server: 'local-dns', timeout: '1s' },
      { rule_set: ['direct'], action: 'route', server: 'local-dns-2' },
      { rule_set: ['google'], query_type: ['A'], action: 'route', server: 'fakeip' },
      { query_type: ['HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' },
    ],
  };
  const original = JSON.stringify(tpl);
  const script = async (args) => {
    await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
    const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
    const ctx = {
      $arguments: args,
      $files: [original],
      $content: null,
      produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
      console,
    };
    vm.createContext(ctx);
    await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
    return JSON.parse(ctx.$content);
  };

  const dual = await script({ name: 'kitty' });
  assert.deepEqual(dual.dns.rules, tpl.dns.rules);

  const ipv4 = await script({ name: 'kitty', ipv4: '1' });
  assert.deepEqual(ipv4.dns.rules, [
    { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' },
    { rule_set: ['overrides'], query_type: ['A'], action: 'route', server: 'fakeip' },
    { rule_set: ['selfhost'], action: 'evaluate', server: 'local-dns', timeout: '1s' },
    { rule_set: ['direct'], action: 'route', server: 'local-dns-2' },
    { rule_set: ['google'], query_type: ['A'], action: 'route', server: 'fakeip' },
    { query_type: ['HTTPS', 'SVCB'], action: 'predefined', rcode: 'NOERROR' },
  ]);
  assert.equal(
    ipv4.dns.rules.some(
      (r) => r.server === 'fakeip' && Array.isArray(r.query_type) && r.query_type.includes('AAAA'),
    ),
    false,
  );
});

test('真实模板：默认自适应规则原样保留；ipv4=1 旧入口彻底去 IPv6 且保留选择器/业务规则', async () => {
  const { renderSingbox } = await import('../build/render-singbox.mjs');
  const { loadAll } = await import('../build/load.mjs');
  const tpl = JSON.parse(renderSingbox({ ...loadAll(), baseUrl: 'https://base/dist' }));
  const original = JSON.stringify(tpl);
  const script = async (args) => {
    await emitScripts({ regionsPath: 'config/regions.yaml', outDir });
    const code = readFileSync(join(outDir, 'singbox.js'), 'utf8');
    const ctx = {
      $arguments: args,
      $files: [original],
      $content: null,
      produceArtifact: async () => [{ type: 'vless', tag: '🇭🇰Hong Kong 03' }],
      console,
    };
    vm.createContext(ctx);
    await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
    return JSON.parse(ctx.$content);
  };

  const dual = await script({ name: 'kitty' });
  const dualFakeip = dual.dns.servers.find((s) => s.type === 'fakeip');
  assert.equal(dualFakeip.inet6_range, 'fc00::/18');
  assert.ok(dual.dns.servers.some((s) => s.tag === 'v6-probe'));
  assert.equal(dual.dns.rules[1].rules[1].default_interface_address[0], '2000::/3');
  assert.ok(dual.dns.rules.some((r) => r.action === 'evaluate' && r.server === 'v6-probe'));
  assert.deepEqual(dual.inbounds[0].address, ['10.66.0.1/30', 'fdfe:dcba:9876::1/126']);
  assert.equal(dual.route.rules.filter((r) => r.action === 'reject').length, 2);
  assert.deepEqual(
    dual.outbounds.filter((o) => o.type === 'selector').map((o) => o.tag),
    ['proxies', 'f1tv', 'ai', 'direct', 'final'],
  );

  const ipv4 = await script({ name: 'kitty', ipv4: '1' });
  const fakeip = ipv4.dns.servers.find((s) => s.type === 'fakeip');
  assert.equal('inet6_range' in fakeip, false);
  assert.equal(ipv4.dns.servers.some((s) => s.tag === 'v6-probe'), false);
  assert.equal(ipv4.dns.strategy, 'ipv4_only');
  assert.deepEqual(ipv4.inbounds[0].address, ['10.66.0.1/30']);
  assert.deepEqual(ipv4.dns.rules[0], {
    query_type: ['AAAA'],
    action: 'predefined',
    rcode: 'NOERROR',
  });
  assert.equal(
    JSON.stringify(ipv4.dns.rules).includes('default_interface_address'),
    false,
    '强制 IPv4 不依赖运行时判断',
  );
  assert.equal(
    ipv4.dns.rules.some((r) => r.match_response === 'v6-answer' || r.server === 'v6-probe'),
    false,
  );
  for (const rule of ipv4.dns.rules) {
    assert.equal(
      rule.server === 'fakeip' && rule.query_type?.includes('AAAA'),
      false,
      `AAAA 不能送往无 inet6_range 的 fakeip: ${JSON.stringify(rule)}`,
    );
  }
  assert.deepEqual(ipv4.dns.rules.find((r) => r.rule_set?.[0] === 'overrides'), {
    rule_set: ['overrides'],
    query_type: ['A'],
    action: 'route',
    server: 'fakeip',
  });
  const selfhost = ipv4.dns.rules.find((r) => r.rule_set?.[0] === 'selfhost');
  assert.deepEqual(selfhost, {
    rule_set: ['selfhost'],
    action: 'evaluate',
    server: 'local-dns',
    timeout: '1s',
  });
  assert.deepEqual(
    ipv4.route.rules.filter((r) => r.action === 'reject'),
    [
      { ip_version: 6, action: 'reject' },
      { ip_cidr: ['::/0'], action: 'reject' },
    ],
  );
  assert.equal(JSON.stringify(ipv4.route.rules).includes('default_interface_address'), false);
  assert.deepEqual(
    ipv4.outbounds.filter((o) => o.type === 'selector').map((o) => o.tag),
    ['proxies', 'f1tv', 'ai', 'direct', 'final'],
  );
  const ipv4F1 = ipv4.dns.rules.filter((r) => r.rule_set?.includes('f1tv-dns'));
  assert.deepEqual(ipv4F1, [
    { rule_set: ['f1tv-dns'], query_type: ['A'], action: 'route', server: 'fakeip' },
  ]);
  const dualF1 = dual.dns.rules.filter((r) => r.rule_set?.includes('f1tv-dns'));
  assert.deepEqual(dualF1, [
    { rule_set: ['f1tv-dns'], query_type: ['A', 'AAAA'], action: 'route', server: 'fakeip' },
  ]);
});

test('剔除 sing-box 1.14 不认的 TLS 字段（certificate_sha256 / client_certificate_sha256）', async () => {
  const proxies = [
    {
      type: 'hysteria2',
      tag: '🇬🇧英国伦敦01|流媒体|0.1x',
      server: '203.0.113.9',
      server_port: 60000,
      password: 'x',
      tls: {
        enabled: true,
        server_name: 'bilibili-gb.biliimg.com',
        insecure: true,
        certificate_sha256: ['99g32aj9R65PGN5ackMPsC9+TG43qII9uSmh4bh5KqE='],
        client_certificate_sha256: ['abc'],
      },
    },
    {
      type: 'vless',
      tag: '🇭🇰香港 01',
      server: '203.0.113.10',
      server_port: 443,
      uuid: 'b6208e96-bad2-4d99-8f76-1dcc8f759d93',
      tls: { enabled: true, server_name: 'a.example.com', utls: { enabled: true, fingerprint: 'chrome' } },
    },
  ];
  const out = await runSingbox(proxies);
  const hy2 = out.outbounds.find((o) => o.type === 'hysteria2');
  assert.equal('certificate_sha256' in hy2.tls, false, '1.15 才有的字段必须剔除，否则客户端 decode config 失败');
  assert.equal('client_certificate_sha256' in hy2.tls, false);
  assert.equal(hy2.tls.server_name, 'bilibili-gb.biliimg.com', '其余 tls 字段要原样保留');
  assert.equal(hy2.tls.insecure, true);
  const vless = out.outbounds.find((o) => o.type === 'vless');
  assert.deepEqual(vless.tls.utls, { enabled: true, fingerprint: 'chrome' }, '不相关的 tls 字段不受影响');
});
