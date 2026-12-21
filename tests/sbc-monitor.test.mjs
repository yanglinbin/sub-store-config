import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const MONITOR = resolve('server/sbc-monitor.sh');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ssc-monitor-'));
  const bin = join(root, 'bin');
  const state = join(root, 'state');
  const alertLog = join(root, 'alerts.log');
  const adaptive = join(root, 'config.adaptive.json');
  writeFileSync(adaptive, '{}');
  const dnsBody = join(root, 'dns.json');
  const groupBody = join(root, 'group.json');
  writeFileSync(dnsBody, '{"Status":0}');
  writeFileSync(groupBody, '{"ok":100}');
  const recent = new Date().toISOString();
  const fake = (name, body) => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };
  const mkdir = join(root, 'bin');
  spawnSync('mkdir', ['-p', mkdir]);
  fake(
    'curl',
    `case "$*" in
  *"/dns/query"*) cat "${dnsBody}" ;;
  *"/proxies"*) cat "$FAKE_PROXIES" ;;
  *"/group/"*) cat "${groupBody}" ;;
  *) printf '%s' "$FAKE_VERSION" ;;
esac`,
  );
  fake('jq', `exec /usr/bin/jq "$@"`);
  fake('systemctl', `exit 0`);
  fake('ip', `printf '%s' "\${FAKE_IP_OUTPUT:-}"`);
  fake('alert', `printf '%s\\n' "$*" >> "$FAKE_ALERT_LOG"`);
  writeFileSync(
    join(root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        香港: {
          type: 'URLTest',
          now: '🇭🇰香港•移联01',
          all: ['🇭🇰香港•移联01'],
          history: [{ time: recent, delay: 100 }],
        },
        '🇭🇰香港•移联01': { type: 'VLESS', history: [{ time: recent, delay: 100 }] },
      },
    }),
  );
  return {
    root,
    bin,
    state,
    alertLog,
    adaptive,
    run(extra = {}) {
      return spawnSync('sh', [MONITOR], {
        encoding: 'utf8',
        env: {
          ...process.env,
          SBC_MONITOR_API: 'http://fixture.invalid',
          SBC_MONITOR_STATE_DIR: state,
          SBC_MONITOR_ADAPTIVE: adaptive,
          SBC_ALERT: join(bin, 'alert'),
          SBC_CURL: join(bin, 'curl'),
          SBC_JQ: join(bin, 'jq'),
          SBC_SYSTEMCTL: join(bin, 'systemctl'),
          SBC_IP: join(bin, 'ip'),
          FAKE_VERSION: '{"version":"fixture"}',
          FAKE_PROXIES: join(root, 'proxies.json'),
          FAKE_ALERT_LOG: alertLog,
          SBC_MONITOR_COOLDOWN: '1800',
          SBC_MONITOR_DNS: '1',
          ...extra,
        },
      });
    },
  };
}

test('sbc-monitor --simulate 演示去重/冷却/恢复且不发送真实通知', () => {
  const r = spawnSync('sh', [MONITOR, '--simulate'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /冷却中/);
  assert.match(r.stdout, /已恢复/);
  assert.match(r.stdout, /预期=1\/1\/2/);
  assert.match(r.stdout, /未发送真实通知/);
});

test('sbc-monitor --dry-run 不创建状态文件', () => {
  const f = fixture();
  const r = spawnSync('sh', [MONITOR, '--dry-run'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SBC_MONITOR_API: 'http://fixture.invalid',
      SBC_MONITOR_STATE_DIR: f.state,
      SBC_MONITOR_ADAPTIVE: f.adaptive,
      SBC_CURL: join(f.bin, 'curl'),
      SBC_JQ: join(f.bin, 'jq'),
      SBC_SYSTEMCTL: join(f.bin, 'systemctl'),
      SBC_IP: join(f.bin, 'ip'),
      FAKE_VERSION: '{"version":"fixture"}',
      FAKE_PROXIES: join(f.root, 'proxies.json'),
    },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(f.state), false);
});

test('sbc-monitor 健康时不告警', () => {
  const f = fixture();
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(f.alertLog), false);
});

test('sbc-monitor：过期但主动复核成功视为空闲，不告警', () => {
  const f = fixture();
  writeFileSync(
    join(f.root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        香港: {
          type: 'URLTest',
          now: '🇭🇰香港•移联01',
          all: ['🇭🇰香港•移联01'],
          history: [{ time: '2026-12-21T17:00:00+08:00', delay: 100 }],
        },
        '🇭🇰香港•移联01': { type: 'VLESS', history: [{ time: '2026-12-21T17:00:00+08:00', delay: 100 }] },
      },
    }),
  );
  writeFileSync(join(f.root, 'group.json'), '{"node":100}');
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(f.alertLog), false);
});

test('sbc-monitor：过期且主动复核失败才告警', () => {
  const f = fixture();
  writeFileSync(
    join(f.root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        香港: {
          type: 'URLTest',
          now: '🇭🇰香港•移联01',
          all: ['🇭🇰香港•移联01'],
          history: [{ time: '2026-12-21T17:00:00+08:00', delay: 100 }],
        },
        '🇭🇰香港•移联01': { type: 'VLESS', history: [{ time: '2026-12-21T17:00:00+08:00', delay: 100 }] },
      },
    }),
  );
  writeFileSync(join(f.root, 'group.json'), '{}');
  f.run({ SBC_MONITOR_PROBE_MIN_INTERVAL: '0' });
  const r = f.run({ SBC_MONITOR_PROBE_MIN_INTERVAL: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(f.alertLog, 'utf8'), /sbc-monitor:batch/);
});

test('sbc-monitor：多组异常聚合成一条告警', () => {
  const f = fixture();
  const old = '2026-12-21T17:00:00+08:00';
  writeFileSync(
    join(f.root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        香港: { type: 'URLTest', now: 'hk', all: ['hk'], history: [{ time: old, delay: 100 }] },
        台湾: { type: 'URLTest', now: 'tw', all: ['tw'], history: [{ time: old, delay: 100 }] },
        日本: { type: 'URLTest', now: 'jp', all: ['jp'], history: [{ time: old, delay: 100 }] },
        hk: { type: 'VLESS', history: [{ time: old, delay: 100 }] },
        tw: { type: 'VLESS', history: [{ time: old, delay: 100 }] },
        jp: { type: 'VLESS', history: [{ time: old, delay: 100 }] },
      },
    }),
  );
  writeFileSync(join(f.root, 'group.json'), '{}');
  f.run({ SBC_MONITOR_PROBE_MIN_INTERVAL: '0' });
  const r = f.run({ SBC_MONITOR_PROBE_MIN_INTERVAL: '0' });
  assert.equal(r.status, 0, r.stderr);
  const lines = readFileSync(f.alertLog, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /batch/);
});

test('sbc-monitor：DNS 空 AAAA 是预期，不作为失败', () => {
  const f = fixture();
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(f.alertLog), false);
});

test('sbc-monitor：DNS 连续失败才告警，恢复后清除', () => {
  const f = fixture();
  writeFileSync(join(f.root, 'dns.json'), '{"Status":2}');
  const bad = f.run();
  assert.equal(bad.status, 0, bad.stderr);
  assert.match(readFileSync(f.alertLog, 'utf8'), /sbc-monitor:batch/);
  writeFileSync(join(f.root, 'dns.json'), '{"Status":0}');
  const good = f.run();
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /dns 已恢复/);
});

test('sbc-monitor：urltest 无当前节点时告警，恢复后不重复', () => {
  const f = fixture();
  writeFileSync(
    join(f.root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        香港: { type: 'URLTest', now: '', all: ['🇭🇰香港•移联01'], history: [] },
        '🇭🇰香港•移联01': { type: 'VLESS', history: [] },
      },
    }),
  );
  const bad = f.run();
  assert.equal(bad.status, 0, bad.stderr);
  const text = readFileSync(f.alertLog, 'utf8');
  assert.match(text, /sbc-monitor:batch/);
  const bad2 = f.run();
  assert.equal(bad2.status, 0, bad2.stderr);
  assert.equal((readFileSync(f.alertLog, 'utf8').match(/sbc-monitor:batch/g) || []).length, 1);
});

test('sbc-monitor：有公网 IPv6 但配置缺 v6-probe 时告警', () => {
  const f = fixture();
  const r = f.run({ FAKE_IP_OUTPUT: '3: eth0 inet6 240e::1/64 scope global\n' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(f.alertLog, 'utf8'), /sbc-monitor:batch/);
});

test('sbc-monitor：ai 选择器出口异常时告警', () => {
  const f = fixture();
  writeFileSync(
    join(f.root, 'proxies.json'),
    JSON.stringify({
      proxies: {
        ai: { type: 'Selector', now: 'unexpected-node', all: ['unexpected-node', 'DIRECT'] },
        'unexpected-node': { type: 'VLESS', history: [{ time: new Date().toISOString(), delay: 100 }] },
      },
    }),
  );
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(f.alertLog, 'utf8'), /sbc-monitor:batch/);
});
