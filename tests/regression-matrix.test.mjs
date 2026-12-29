import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { loadAll } from '../build/load.mjs';
import { buildRuleSet, toDnsDomainRuleSet } from '../build/rulesets.mjs';
import { renderSingbox } from '../build/render-singbox.mjs';
import { parseCidr } from '../build/cidr.mjs';

test('overrides 精确补上 copilot.microsoft.com，不扩大 Microsoft 整类直连', async () => {
  const { modules } = loadAll();
  const rs = await buildRuleSet('overrides', modules.overrides);
  const suffixes = rs.entries
    .filter(({ type }) => type === 'DOMAIN-SUFFIX')
    .map(({ value }) => value);
  assert.ok(suffixes.includes('copilot.microsoft.com'));
  assert.ok(suffixes.includes('gstatic.com'));
  assert.ok(suffixes.includes('googleapis.com'));
  assert.ok(suffixes.includes('pki.goog'));
  assert.equal(suffixes.includes('microsoft.com'), false);
  assert.equal(new Set(suffixes).size, suffixes.length);
});

test('f1tv 的 DNS 视图只含域名后缀，排除 MultiViewer.exe 进程条件', async () => {
  const { modules } = loadAll();
  const rs = await buildRuleSet('f1tv', modules.f1tv);
  assert.ok(!rs.entries.some(({ type, value }) => type === 'PROCESS-NAME' && value === 'MultiViewer.exe'));
  const dns = toDnsDomainRuleSet(rs.entries);
  assert.deepEqual(dns.rules[0].domain_suffix, [
    'formula1.com',
    'livetiming-proxy.multiviewer.dev',
    'api.multiviewer.dev',
  ]);
  assert.equal(dns.rules.some((rule) => 'process_name' in rule), false);
});

test('steam 域名保持 4 条，CIDR 为原 40 条的精确最小并集（17 条）', () => {
  const steam = parse(readFileSync('rules/custom/steam-domain.yaml', 'utf8'));
  const steamIp = parse(readFileSync('rules/custom/steam-ip.yaml', 'utf8'));
  assert.ok(!steam.ip_cidr && !steamIp.domain_suffix);
  assert.deepEqual(steam.domain_suffix, [
    'steamcontent.com',
    'api.steampowered.com',
    'cm.steampowered.com',
    'steamserver.net',
  ]);
  assert.deepEqual(steamIp.ip_cidr, [
    '102.10.125.0/24',
    '103.10.124.0/23',
    '103.28.54.0/23',
    '146.66.152.0/22',
    '153.254.86.0/23',
    '155.133.224.0/22',
    '155.133.230.0/23',
    '155.133.232.0/21',
    '155.133.240.0/20',
    '162.254.192.0/21',
    '185.25.182.0/23',
    '190.217.32.0/23',
    '192.69.96.0/21',
    '205.185.194.0/23',
    '205.196.6.0/23',
    '208.64.200.0/22',
    '208.78.164.0/22',
  ]);
  for (const cidr of steamIp.ip_cidr) parseCidr(cidr);
});

test('模板默认直连、DNS 回退、F1TV DNS 与 FakeIP 排除范围保持一致', () => {
  const cfg = JSON.parse(renderSingbox({ ...loadAll(), baseUrl: 'https://base/dist' }));
  const { modules } = loadAll();

  assert.equal(cfg.route.final, 'final');
  assert.equal(cfg.dns.final, 'local-dns');
  assert.deepEqual(cfg.dns.rules.at(-1), { match_response: 'remote-answer-2', action: 'respond' });

  const fakeip = cfg.dns.servers.find((s) => s.tag === 'fakeip');
  assert.equal(fakeip.inet4_range, '198.18.0.0/15');
  assert.equal(fakeip.inet6_range, 'fc00::/18');
  assert.deepEqual(modules.lancidr.excludeCidr, [fakeip.inet4_range, fakeip.inet6_range]);

  const f1tvA = cfg.dns.rules.find(
    (r) => Array.isArray(r.rule_set) && r.rule_set[0] === 'f1tv' && r.query_type?.includes('A'),
  );
  assert.equal(f1tvA.server, 'fakeip');
  const f1tvAAAA = cfg.dns.rules.find(
    (r) => Array.isArray(r.rule_set) && r.rule_set[0] === 'f1tv' && r.query_type?.includes('AAAA'),
  );
  assert.deepEqual(f1tvAAAA, {
    rule_set: ['f1tv'],
    query_type: ['AAAA', 'HTTPS', 'SVCB'],
    action: 'predefined',
    rcode: 'NOERROR',
  });

  const routeOverrides = cfg.route.rules.find((r) => r.rule_set === 'overrides--subscription');
  assert.deepEqual(routeOverrides, { rule_set: 'overrides--subscription', action: 'route', outbound: 'proxies' });
  const dnsOverrides = cfg.dns.rules.find(
    (r) => Array.isArray(r.rule_set) && r.rule_set[0] === 'overrides--subscription' && r.query_type?.includes('A'),
  );
  assert.equal(dnsOverrides.server, 'fakeip');
});

test('防回环模块覆盖 EasyTier 核心和 GUI 进程', async () => {
  const { modules } = loadAll();
  const { entries } = await buildRuleSet('proxy-apps', modules['proxy-apps']);
  for (const name of ['easytier-core', 'easytier-gui', 'easytier-core.exe', 'easytier-gui.exe']) {
    assert.ok(entries.some(e => e.type === 'PROCESS-NAME' && e.value === name), name);
  }
});
