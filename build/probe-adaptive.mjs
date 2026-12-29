#!/usr/bin/env node
// 隔离运行探测：在 Linux network namespace 里真跑 sing-box 1.15，验证
//   - 纯 IPv4：AAAA 直接空答、不触发 v6 探针、IPv6 字面量被 reject
//   - 正常双栈：地址门 + v6-probe 通过，直连域名保留真实 IPv6，代理及未知域名 AAAA 空答
//   - IPv6 黑洞（接口有全局地址 + 默认路由，但 v6 DNS 不响应）：AAAA 超时后空答回退
//   - 切网：加/删 v6 地址、黑洞恢复后重新判断（disable_cache）
//   - A/AAAA、FakeIP v4、节点域名解析（local-dns，无环）、直连与代理
//   - 旧 ipv4=1 入口：双栈环境下仍强制只跑 IPv4
//
// 需要 Linux + root（用于 ip netns）；在 macOS / 非 root 下会明确 SKIP。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';

const ADAPTIVE_TEMPLATE = 'dist/singbox/template.json';
const ADAPTIVE_SCRIPT = 'dist/scripts/singbox.js';

if (process.platform !== 'linux') {
  console.log('… probe:adaptive 仅支持 Linux，已跳过（isolated runtime probe 需要在 Linux netns 里运行）');
  process.exit(0);
}
if (typeof process.getuid === 'function' && process.getuid() !== 0) {
  console.log('… probe:adaptive 需要 root（ip netns），已跳过');
  process.exit(0);
}
for (const file of [ADAPTIVE_TEMPLATE, ADAPTIVE_SCRIPT]) {
  if (!existsSync(file)) {
    console.error(`✖ 缺少 ${file}，请先运行 npm run build`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ip = (args, ns) =>
  execFileSync('ip', ns ? ['netns', 'exec', ns, 'ip', ...args] : args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
const pct = (ms) => `${ms}ms`;

const pid = process.pid;
const clientNs = `sbc-c-${pid}`;
const upNs = `sbc-u-${pid}`;
const vethC = `vc${pid % 100000}`;
const vethU = `vu${pid % 100000}`;
const tmp = mkdtempSync(join(tmpdir(), 'ssc-adaptive-probe-'));
const logFile = join(tmp, 'upstream.jsonl');
const readyFile = join(tmp, 'ready');
const blackholeFile = join(tmp, 'blackhole');
const clientHelper = resolve('build/probe-adaptive-client.mjs');
const upstreamHelper = resolve('build/probe-adaptive-upstream.mjs');
const children = [];
let namespacesCreated = false;

function cleanup() {
  for (const child of children) {
    try {
      child.kill('SIGTERM');
    } catch {}
  }
  if (namespacesCreated) {
    try {
      ip(['netns', 'del', clientNs]);
    } catch {}
    try {
      ip(['netns', 'del', upNs]);
    } catch {}
  }
  try {
    rmSync(tmp, { recursive: true, force: true });
  } catch {}
}
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

function readUpstream() {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
function clearUpstream() {
  writeFileSync(logFile, '');
}

function callClient(args, timeout = 6000) {
  const res = spawnSync(
    'ip',
    ['netns', 'exec', clientNs, process.execPath, clientHelper, ...args],
    { encoding: 'utf8', timeout },
  );
  const line = (res.stdout || '').trim().split('\n').filter(Boolean).at(-1);
  if (!line) {
    return { error: (res.stderr || res.error?.message || 'no output').trim() };
  }
  try {
    return JSON.parse(line);
  } catch {
    return { error: `bad client output: ${line}` };
  }
}

async function waitForClient() {
  for (let i = 0; i < 80; i++) {
    const res = callClient(['version'], 1500);
    if (res.status === 200) return;
    await sleep(100);
  }
  throw new Error('clash_api 未就绪');
}

class Client {
  constructor(label, file) {
    this.label = label;
    this.file = file;
    this.logPath = join(tmp, `${label}.log`);
    writeFileSync(this.logPath, '');
    this.child = spawn('ip', ['netns', 'exec', clientNs, 'sing-box', 'run', '-c', file], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(this.child);
    this.child.stdout.on('data', (chunk) => appendFileSync(this.logPath, chunk));
    this.child.stderr.on('data', (chunk) => appendFileSync(this.logPath, chunk));
    this.exited = false;
    this.child.on('exit', () => {
      this.exited = true;
    });
  }
  log() {
    return existsSync(this.logPath) ? readFileSync(this.logPath, 'utf8') : '';
  }
  async stop() {
    if (this.exited) return;
    this.child.kill('SIGTERM');
    for (let i = 0; i < 30 && !this.exited; i++) await sleep(100);
    if (!this.exited) this.child.kill('SIGKILL');
    await sleep(200);
  }
}

async function buildConfig(name, { ipv4 = false, redirect = true } = {}) {
  const template = readFileSync(ADAPTIVE_TEMPLATE, 'utf8');
  const script = readFileSync(ADAPTIVE_SCRIPT, 'utf8');
  const ctx = {
    $arguments: { name: 'probe', ...(redirect ? { redirect: '1' } : {}), ...(ipv4 ? { ipv4: '1' } : {}) },
    $files: [template],
    $content: null,
    produceArtifact: async () => [
      {
        type: 'socks',
        tag: '🇭🇰Hong Kong 03',
        server: 'node.test',
        server_port: 1080,
        version: '5',
      },
    ],
    console,
  };
  vm.createContext(ctx);
  await vm.runInContext(`(async () => {\n${script}\n})()`, ctx);
  const cfg = JSON.parse(ctx.$content);

  // 保留生成脚本的服务器入口断言（之后替换成探测用 mixed）
  const generatedTun = cfg.inbounds.find((i) => i.type === 'tun');
  if (redirect) {
    assert.equal(generatedTun.auto_redirect, true, 'redirect=1 应注入 auto_redirect');
    const serverFile = join(tmp, `${name}-server.json`);
    writeFileSync(serverFile, JSON.stringify(cfg));
    execFileSync('sing-box', ['check', '-c', serverFile], { stdio: 'inherit' });
  }

  cfg.inbounds = [{ type: 'mixed', tag: 'mixed-in', listen: '127.0.0.1', listen_port: 17890 }];
  cfg.route.rule_set = cfg.route.rule_set.map((ruleSet) => {
    const match = /singbox\/rules\/([^/]+\.(?:srs|json))$/.exec(ruleSet.url);
    if (!match) return ruleSet;
    return {
      type: 'local',
      tag: ruleSet.tag,
      format: match[1].endsWith('.srs') ? 'binary' : 'source',
      path: resolve('dist/singbox/rules', match[1]),
    };
  });
  cfg.dns.servers = cfg.dns.servers.map((server) => {
    if (server.type === 'fakeip') return server;
    if (server.tag === 'v6-probe') {
      return { type: 'udp', tag: 'v6-probe', server: '2001:db8:9::1', server_port: 5353 };
    }
    if (server.tag === 'remote-dns' || server.tag === 'remote-dns-2') {
      return {
        type: 'tcp',
        tag: server.tag,
        server: '10.66.0.1',
        server_port: 5353,
        detour: 'proxies',
      };
    }
    return { type: 'udp', tag: server.tag, server: '10.66.0.1', server_port: 5353 };
  });
  cfg.experimental.clash_api = { external_controller: '127.0.0.1:19090' };
  cfg.experimental.cache_file = {
    ...cfg.experimental.cache_file,
    path: join(tmp, `${name}.cache.db`),
  };
  cfg.log = { level: 'debug', timestamp: false };

  const file = join(tmp, `${name}.json`);
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  execFileSync('sing-box', ['check', '-c', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  return { file, cfg, generatedTun };
}

async function dns(name, type) {
  const start = Date.now();
  const res = callClient(['dns', name, type]);
  const elapsed = Date.now() - start;
  if (res.error) return { error: res.error, elapsed };
  if (res.status !== 200) return { error: `http ${res.status}`, elapsed };
  const json = res.json;
  return {
    status: json.Status,
    answers: (json.Answer || [])
      .filter((answer) => answer.type === 1 || answer.type === 28)
      .map((answer) => answer.data),
    elapsed,
  };
}

async function fetchViaProxy(url) {
  const start = Date.now();
  const res = callClient(['fetch', url]);
  const elapsed = Date.now() - start;
  // spawnSync 阻塞了父进程事件循环，先让 sing-box 的 stdout/stderr 日志事件排空
  await sleep(80);
  return { ...res, elapsed };
}

async function waitDns(name, type, predicate, timeout = 6000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await dns(name, type);
    if (!last.error && predicate(last)) return last;
    await sleep(250);
  }
  throw new Error(`等待 DNS ${name} ${type} 超时，最后结果: ${JSON.stringify(last)}`);
}

const fake4 = (r) => !r.error && r.answers.some((a) => a.startsWith('198.18.') || a.startsWith('198.19.'));
const empty = (r) => !r.error && r.answers.length === 0;
const hasV6Target = (r) => !r.error && r.answers.includes('2001:db8:1::1');

function addClientV6() {
  ip(['-6', 'addr', 'add', '2001:db8:1::2/64', 'dev', vethC, 'nodad'], clientNs);
  ip(['-6', 'route', 'add', 'default', 'via', '2001:db8:1::1'], clientNs);
}
function removeClientV6() {
  ip(['-6', 'route', 'del', 'default'], clientNs);
  ip(['-6', 'addr', 'del', '2001:db8:1::2/64', 'dev', vethC], clientNs);
}

async function main() {
  console.log('… 创建隔离 network namespace（不影响生产网络）');
  ip(['netns', 'add', clientNs]);
  ip(['netns', 'add', upNs]);
  namespacesCreated = true;
  ip(['link', 'add', vethC, 'type', 'veth', 'peer', 'name', vethU]);
  ip(['link', 'set', vethC, 'netns', clientNs]);
  ip(['link', 'set', vethU, 'netns', upNs]);

  for (const ns of [clientNs, upNs]) {
    ip(['link', 'set', 'lo', 'up'], ns);
    try {
      execFileSync('ip', ['netns', 'exec', ns, 'sh', '-c', 'test ! -w /proc/sys/net/ipv6/conf/all/disable_ipv6 || echo 0 > /proc/sys/net/ipv6/conf/all/disable_ipv6']);
    } catch {}
  }
  ip(['addr', 'add', '10.66.0.2/24', 'dev', vethC], clientNs);
  ip(['link', 'set', vethC, 'up'], clientNs);
  ip(['route', 'add', 'default', 'via', '10.66.0.1'], clientNs);

  ip(['addr', 'add', '10.66.0.1/24', 'dev', vethU], upNs);
  ip(['link', 'set', vethU, 'up'], upNs);
  ip(['-6', 'addr', 'add', '2001:db8:1::1/64', 'dev', vethU, 'nodad'], upNs);
  ip(['-6', 'addr', 'add', '2001:db8:9::1/128', 'dev', 'lo', 'nodad'], upNs);

  const upstream = spawn(
    'ip',
    ['netns', 'exec', upNs, process.execPath, upstreamHelper, logFile, readyFile, blackholeFile],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  children.push(upstream);
  let upstreamErr = '';
  upstream.stderr.on('data', (chunk) => (upstreamErr += chunk));
  for (let i = 0; i < 100 && !existsSync(readyFile); i++) await sleep(100);
  if (!existsSync(readyFile)) throw new Error(`测试上游未就绪：${upstreamErr}`);
  console.log('✔ 隔离测试网络就绪（v4 10.66.0.0/24 / v6 2001:db8::/32）');

  // ---------- 自适应配置 ----------
  const adaptive = await buildConfig('adaptive');
  const c = adaptive.cfg;
  assert.deepEqual(adaptive.generatedTun.address, ['10.66.0.1/30', 'fdfe:dcba:9876::1/126']);
  assert.equal(c.dns.servers.some((s) => s.tag === 'v6-probe'), true);
  assert.equal(c.dns.strategy, 'prefer_ipv4');
  assert.equal(c.route.auto_detect_interface, true);
  assert.equal(c.route.default_domain_resolver, 'local-dns');
  assert.equal(c.dns.servers.find((s) => s.tag === 'local-dns').detour, undefined);
  assert.deepEqual(
    c.outbounds.filter((o) => o.type === 'selector').map((o) => o.tag),
    ['proxies', 'f1tv', 'ai', 'direct', 'final'],
  );
  assert.ok(c.outbounds.some((o) => o.type === 'socks' && o.tag === '🇭🇰Hong Kong 03'));
  console.log('✔ 自适应配置结构：选择器/分组保留，节点解析直连 local-dns，无环路');

  let client = new Client('adaptive', adaptive.file);
  await waitForClient();
  await sleep(200);

  // 1) 纯 IPv4
  clearUpstream();
  const a4 = await dns('www.googleapis.com', 'A');
  assert.ok(fake4(a4), `纯 v4 A 应返回 FakeIP v4，实际 ${JSON.stringify(a4)}`);
  const v6QueriesBefore = readUpstream().filter((e) => e.kind.startsWith('dns-v6')).length;
  const aaaa4 = await dns('www.googleapis.com', 'AAAA');
  assert.ok(empty(aaaa4), `纯 v4 AAAA 应空答，实际 ${JSON.stringify(aaaa4)}`);
  assert.ok(aaaa4.elapsed < 700, `纯 v4 AAAA 不应等探针，实际 ${pct(aaaa4.elapsed)}`);
  const v6QueriesAfter = readUpstream().filter((e) => e.kind.startsWith('dns-v6')).length;
  assert.equal(v6QueriesAfter, v6QueriesBefore, '纯 v4 不应发起 v6 探针');
  const directAaaa4 = await dns('sub-store.yilabao.top', 'AAAA');
  assert.ok(empty(directAaaa4), '纯 v4 直连域名 AAAA 也应空答');
  const directA4 = await dns('sub-store.yilabao.top', 'A');
  assert.ok(directA4.answers.includes('10.66.0.1'), `直连 A 应来自本地 DNS，实际 ${JSON.stringify(directA4)}`);

  let res = await fetchViaProxy(`http://${a4.answers[0]}:8080/`);
  assert.equal(res.status, 200, `纯 v4 经节点访问 FakeIP v4 应成功：${JSON.stringify(res)}`);
  let events = readUpstream();
  assert.ok(
    events.some((e) => e.kind === 'socks-connect' && e.host === 'www.googleapis.com'),
    'FakeIP 应反解为域名并把域名交给节点',
  );
  assert.ok(
    events.some((e) => e.kind === 'dns-v4' && e.name === 'node.test'),
    '节点域名必须由 local-dns 解析（不能走 proxies 造成解析环路）',
  );

  res = await fetchViaProxy('http://sub-store.yilabao.top:8080/');
  assert.equal(res.status, 200, `直连域名应解析并直连成功：${JSON.stringify(res)}`);
  events = readUpstream();
  assert.ok(
    events.some(
      (e) =>
        e.kind === 'http' &&
        String(e.host).startsWith('sub-store.yilabao.top') &&
        e.local === '10.66.0.1',
    ),
  );

  res = await fetchViaProxy('http://[2001:db8:1::1]:8080/');
  assert.notEqual(res.status, 200, '纯 v4 直连 IPv6 字面量必须被拒绝');
  assert.ok(res.elapsed < 1000, `拒绝应快速返回，实际 ${pct(res.elapsed)}`);
  assert.ok(!readUpstream().some((e) => e.kind === 'http' && e.local === '2001:db8:1::1'));
  assert.match(client.log(), /ip_version=6 .*=> reject/, '应命中前置 IPv6 reject 规则');

  res = await fetchViaProxy('http://adaptive-v6only-probe-7391.com:8080/');
  assert.notEqual(res.status, 200, '纯 v4 经 resolve 解析出的 IPv6 也必须被拒绝');
  assert.ok(res.elapsed < 1500, `解析后拒绝也不应发 v6 出站，实际 ${pct(res.elapsed)}`);
  // resolve 复用 DNS 规则，纯 IPv4 时先拦截 AAAA，只有 A 查询进入竞速。
  const lookups = readUpstream().filter(e => e.name === 'adaptive-v6only-probe-7391.com');
  for (const kind of ['dns-v4', 'dns-tcp']) {
    assert.ok(lookups.some(e => e.kind === kind && e.qtype === 1), `未命中域名应查询 ${kind}`);
  }
  assert.match(client.log(), /lookup adaptive-v6only-probe-7391\.com: empty result/);
  assert.ok(!readUpstream().some(e => e.kind === 'http' && e.local === '2001:db8:1::1'));
  console.log('✔ 纯 IPv4：AAAA 空答（无探针）、A/FakeIP v4、节点 local-dns 解析、直连代理正常、IPv6 出站被拒');

  // 2) 正常双栈
  addClientV6();
  await sleep(1300);
  clearUpstream();
  const aaaaDual = await waitDns('www.googleapis.com', 'AAAA', empty, 6000);
  assert.ok(empty(aaaaDual), `双栈代理域名 AAAA 应空答，实际 ${JSON.stringify(aaaaDual)}`);
  const directAaaaDual = await waitDns('sub-store.yilabao.top', 'AAAA', hasV6Target, 6000);
  assert.ok(hasV6Target(directAaaaDual), '双栈直连域名应保留真实 AAAA');
  const unknownAaaaDual = await waitDns('example.com', 'AAAA', empty, 6000);
  assert.ok(empty(unknownAaaaDual), '双栈未命中域名 AAAA 应空答');
  const aDual = await dns('www.googleapis.com', 'A');
  assert.ok(fake4(aDual), '双栈 A 仍走 FakeIP v4');
  assert.ok(
    readUpstream().some((e) => e.kind === 'dns-v6' && e.qtype === 28),
    '双栈 AAAA 应先经过 v6-probe 真实 IPv6 往返',
  );

  res = await fetchViaProxy('http://[2001:db8:1::1]:8080/');
  assert.equal(res.status, 200, `双栈应保留可用 IPv6 直连：${JSON.stringify(res)}`);
  assert.ok(res.body.includes('ok:2001:db8:1::1'), `直连 IPv6 应到达 v6 origin，实际 ${res.body}`);
  console.log('✔ 正常双栈：优先 IPv4，代理 AAAA 空答，直连保留真实 IPv6');

  // 3) IPv6 黑洞（有地址、有默认路由，但 v6 DNS 不响应）
  writeFileSync(blackholeFile, '1');
  await sleep(100);
  clearUpstream();
  const aaaaBlackhole = await dns('www.googleapis.com', 'AAAA');
  assert.ok(empty(aaaaBlackhole), `IPv6 黑洞时 AAAA 应回退空答，实际 ${JSON.stringify(aaaaBlackhole)}`);
  assert.ok(
    aaaaBlackhole.elapsed >= 700 && aaaaBlackhole.elapsed < 4000,
    `黑洞应等待探针超时后回退，实际 ${pct(aaaaBlackhole.elapsed)}`,
  );
  assert.ok(readUpstream().some((e) => e.kind === 'dns-v6-drop'), '黑洞模拟应丢弃 v6 探针');
  const directAaaaBlackhole = await dns('sub-store.yilabao.top', 'AAAA');
  assert.ok(empty(directAaaaBlackhole), '黑洞时直连域名 AAAA 也应回退空答');
  const aBlackhole = await dns('www.googleapis.com', 'A');
  assert.ok(fake4(aBlackhole), '黑洞时 A 仍应正常');
  res = await fetchViaProxy(`http://${aBlackhole.answers[0]}:8080/`);
  assert.equal(res.status, 200, '黑洞时经 FakeIP v4 的代理访问仍应正常');

  rmSync(blackholeFile, { force: true });
  await sleep(100);
  const recovered = await waitDns('sub-store.yilabao.top', 'AAAA', hasV6Target, 4000);
  assert.ok(hasV6Target(recovered), 'IPv6 恢复后应重新通过探针并恢复直连 AAAA');
  console.log('✔ IPv6 黑洞：有地址无连通时 AAAA 超时回退；恢复后自动重新判断');

  // 4) 切网回纯 IPv4
  removeClientV6();
  await sleep(1200);
  const switched = await waitDns('sub-store.yilabao.top', 'AAAA', empty, 6000);
  assert.ok(empty(switched), '移除全局 IPv6 后 AAAA 应重新变为空答');
  const switchedMeasure = await dns('sub-store.yilabao.top', 'AAAA');
  assert.ok(switchedMeasure.elapsed < 700, `纯 v4 重新判断应快速（不再探针），实际 ${pct(switchedMeasure.elapsed)}`);
  const aAfterSwitch = await dns('www.googleapis.com', 'A');
  assert.ok(fake4(aAfterSwitch), '切回纯 v4 后 A 仍正常');
  res = await fetchViaProxy(`http://${aAfterSwitch.answers[0]}:8080/`);
  assert.equal(res.status, 200, '切回纯 v4 后代理仍可用');
  console.log('✔ 网络切换：移除 IPv6 后立即重新按纯 IPv4 处理');

  await client.stop();

  // ---------- 旧 ipv4=1 兼容入口 ----------
  addClientV6();
  await sleep(1200);
  const legacy = await buildConfig('legacy-ipv4', { ipv4: true });
  const lc = legacy.cfg;
  assert.deepEqual(legacy.generatedTun.address, ['10.66.0.1/30']);
  assert.equal(legacy.generatedTun.auto_redirect, true);
  assert.equal(lc.dns.strategy, 'ipv4_only');
  assert.equal(lc.dns.servers.some((s) => s.tag === 'v6-probe'), false);
  assert.equal('inet6_range' in lc.dns.servers.find((s) => s.type === 'fakeip'), false);
  assert.deepEqual(lc.dns.rules[0], { query_type: ['AAAA'], action: 'predefined', rcode: 'NOERROR' });
  assert.equal(JSON.stringify(lc.dns.rules).includes('default_interface_address'), false);
  assert.equal(JSON.stringify(lc.route.rules).includes('default_interface_address'), false);
  assert.ok(lc.route.rules.some((r) => r.action === 'reject' && r.ip_version === 6));
  assert.deepEqual(
    lc.outbounds.filter((o) => o.type === 'selector').map((o) => o.tag),
    ['proxies', 'f1tv', 'ai', 'direct', 'final'],
  );

  client = new Client('legacy-ipv4', legacy.file);
  await waitForClient();
  await sleep(200);
  clearUpstream();
  const legacyAaaa = await dns('www.googleapis.com', 'AAAA');
  assert.ok(empty(legacyAaaa), '旧 ipv4=1 入口即使双栈也应 AAAA 空答');
  assert.ok(legacyAaaa.elapsed < 500, `旧入口 AAAA 应直接空答，实际 ${pct(legacyAaaa.elapsed)}`);
  assert.equal(
    readUpstream().filter((e) => e.kind.startsWith('dns-v6')).length,
    0,
    '旧 ipv4=1 入口不应发起 v6 探针',
  );
  const legacyA = await dns('www.googleapis.com', 'A');
  assert.ok(fake4(legacyA), '旧入口 A 仍返回 FakeIP v4');
  res = await fetchViaProxy(`http://${legacyA.answers[0]}:8080/`);
  assert.equal(res.status, 200, '旧入口经节点代理仍可用');
  res = await fetchViaProxy('http://[2001:db8:1::1]:8080/');
  assert.notEqual(res.status, 200, '旧入口即使在双栈环境也拒绝 IPv6 字面量');
  assert.match(client.log(), /ip_version=6 => reject/, '旧入口应使用无条件 IPv6 reject');
  console.log('✔ 旧 ipv4=1 入口：双栈环境下仍强制 IPv4，AAAA/FakeIP v6/IPv6 出站全部关闭');

  await client.stop();
  upstream.kill('SIGTERM');
  await sleep(200);
  console.log('✔ 隔离运行探测全部通过');
}

try {
  await main();
} catch (error) {
  console.error('✖ 隔离运行探测失败：', error.stack || error);
  for (const name of ['adaptive.log', 'legacy-ipv4.log']) {
    const file = join(tmp, name);
    if (existsSync(file)) {
      const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean);
      console.error(`--- ${name} (tail) ---`);
      console.error(lines.slice(-40).join('\n'));
    }
  }
  const events = readUpstream();
  if (events.length) {
    console.error('--- upstream (tail) ---');
    console.error(events.slice(-20).map((e) => JSON.stringify(e)).join('\n'));
  }
  cleanup();
  process.exit(1);
}
