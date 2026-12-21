import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const UPDATE = resolve('server/sbc-update.sh');
const SWITCH = resolve('server/sbc-switch.sh');

const node = (index) =>
  `{"type":"vless","tag":"node-${index}","server":"node-${index}.example","server_port":${1000 + index},"uuid":"00000000-0000-0000-0000-000000000000"}`;

function adaptiveConfig(marker = 'adaptive-v1') {
  return JSON.stringify({
    marker,
    dns: {
      servers: [
        { type: 'https', tag: 'local-dns', server: '223.5.5.5' },
        { type: 'https', tag: 'v6-probe', server: 'dns.alidns.com', domain_resolver: { server: 'local-dns', strategy: 'ipv6_only' } },
        { type: 'fakeip', tag: 'fakeip', inet4_range: '198.18.0.0/15', inet6_range: 'fc00::/18' },
      ],
      rules: [{ query_type: ['AAAA'], default_interface_address: ['2000::/3'], action: 'evaluate', server: 'v6-probe' }],
    },
    inbounds: [{ type: 'tun', tag: 'tun-in', auto_route: true, auto_redirect: true, address: ['10.66.0.1/30'] }],
    outbounds: [
      ...Array.from({ length: 6 }, (_, i) => JSON.parse(node(i))),
      { type: 'selector', tag: 'ai-openai', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-claude', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-gemini', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-copilot', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'f1tv', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'direct', tag: 'DIRECT' },
    ],
    route: {
      final: 'proxies',
      rules: [
        { rule_set: 'ai-openai', action: 'route', outbound: 'ai-openai' },
        { rule_set: 'ai-claude', action: 'route', outbound: 'ai-claude' },
        { rule_set: 'ai-gemini', action: 'route', outbound: 'ai-gemini' },
        { rule_set: 'ai-copilot', action: 'route', outbound: 'ai-copilot' },
        { rule_set: 'f1tv', action: 'route', outbound: 'f1tv' },
      ],
    },
  });
}

function ipv4Config(marker = 'ipv4-v1') {
  return JSON.stringify({
    marker,
    dns: { servers: [{ type: 'fakeip', tag: 'fakeip', inet4_range: '198.18.0.0/15' }], strategy: 'ipv4_only' },
    inbounds: [{ type: 'tun', tag: 'tun-in', auto_route: true, auto_redirect: true, address: ['10.66.0.1/30'] }],
    outbounds: [
      ...Array.from({ length: 6 }, (_, i) => JSON.parse(node(i))),
      { type: 'selector', tag: 'ai-openai', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-claude', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-gemini', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'ai-copilot', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'selector', tag: 'f1tv', outbounds: ['DIRECT'], default: 'DIRECT' },
      { type: 'direct', tag: 'DIRECT' },
    ],
    route: {
      final: 'proxies',
      rules: [
        { rule_set: 'ai-openai', action: 'route', outbound: 'ai-openai' },
        { rule_set: 'ai-claude', action: 'route', outbound: 'ai-claude' },
        { rule_set: 'ai-gemini', action: 'route', outbound: 'ai-gemini' },
        { rule_set: 'ai-copilot', action: 'route', outbound: 'ai-copilot' },
        { rule_set: 'f1tv', action: 'route', outbound: 'f1tv' },
      ],
    },
  });
}

function withOutboundCount(config, count) {
  const parsed = JSON.parse(config);
  parsed.outbounds = parsed.outbounds.slice(0, count);
  return JSON.stringify(parsed);
}

function newFixture({ active = adaptiveConfig('old-active'), mode = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ssc-server-'));
  const bin = join(root, 'bin');
  const cfgDir = join(root, 'sing-box');
  const stash = join(root, 'stash');
  const defaultsDir = join(root, 'defaults');
  const curlDir = join(root, 'curl');
  mkdirSync(bin, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
  mkdirSync(stash, { recursive: true });
  mkdirSync(defaultsDir, { recursive: true });
  mkdirSync(curlDir, { recursive: true });

  const cfg = join(cfgDir, 'config.json');
  const modeFile = join(defaultsDir, 'sbc-switch');
  const defaultsFile = join(defaultsDir, 'sbc-update');
  const stateFile = join(root, 'systemctl.state');
  const failOnce = join(root, 'fail-restart-once');
  const curlLog = join(root, 'curl.log');
  const systemctlLog = join(root, 'systemctl.log');

  writeFileSync(cfg, active);
  writeFileSync(stateFile, 'active');
  if (mode) writeFileSync(modeFile, `MODE=${mode}\n`);
  writeFileSync(
    defaultsFile,
    [
      'SUBSTORE_FILE_URL=http://fixture.invalid/api/file/singbox-server',
      'SUBSTORE_FILE_URL_IPV4=http://fixture.invalid/api/file/singbox-server-ipv4?noCache=true',
      'REQUIRE_AUTO_REDIRECT=1',
      '',
    ].join('\n'),
  );

  const fake = (name, body) => {
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
  };

  fake(
    'curl',
    `
out=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -fsS|-f|-s|-S) shift ;;
    --retry|--connect-timeout|--max-time) shift 2 ;;
    http*|https*) url=$1; shift ;;
    *) shift ;;
  esac
done
printf '%s\\n' "$url" >> "$FAKE_CURL_LOG"
if [ -f "$FAKE_CURL_FAIL_FILE" ]; then rm -f "$FAKE_CURL_FAIL_FILE"; exit 22; fi
path=\${url%%\\?*}; path=\${path##*/}
[ -f "$FAKE_CURL_DIR/$path" ] || exit 22
cp "$FAKE_CURL_DIR/$path" "$out"
`,
  );
  fake(
    'sing-box',
    `
if [ "$1" = check ]; then
  [ "\${FAKE_SINGBOX_FAIL:-0}" = 1 ] && exit 1
  exit 0
fi
exit 0
`,
  );
  fake(
    'systemctl',
    `
printf '%s\\n' "$*" >> "$FAKE_SYSTEMCTL_LOG"
if [ "$1" = restart ]; then
  if [ -f "$FAKE_FAIL_RESTART_ONCE" ]; then
    rm -f "$FAKE_FAIL_RESTART_ONCE"
    echo failed > "$FAKE_SYSTEMCTL_STATE"
  else
    echo active > "$FAKE_SYSTEMCTL_STATE"
  fi
  exit 0
fi
if [ "$1" = is-active ]; then
  [ "$(cat "$FAKE_SYSTEMCTL_STATE" 2>/dev/null)" = active ]
  exit $?
fi
exit 0
`,
  );

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    SBC_SKIP_CHOWN: '1',
    SBC_POLL_SECONDS: '0',
    SBC_UPDATE_DEFAULTS: defaultsFile,
    SBC_CFG: cfg,
    SBC_CFG_DIR: cfgDir,
    SBC_STASH: stash,
    SBC_MODE_FILE: modeFile,
    SBC_BAK_GLOB: `${cfg}.bak`,
    SBC_SING_BOX: 'sing-box',
    SBC_SYSTEMCTL: 'systemctl',
    FAKE_CURL_DIR: curlDir,
    FAKE_CURL_LOG: curlLog,
    FAKE_CURL_FAIL_FILE: join(root, 'curl.fail'),
    FAKE_SYSTEMCTL_LOG: systemctlLog,
    FAKE_SYSTEMCTL_STATE: stateFile,
    FAKE_FAIL_RESTART_ONCE: failOnce,
  };

  return {
    root,
    bin,
    cfg,
    cfgDir,
    stash,
    modeFile,
    defaultsFile,
    stateFile,
    failOnce,
    curlLog,
    systemctlLog,
    env,
    setCurl(name, content) {
      const file = join(curlDir, name);
      if (content === null) rmSync(file, { force: true });
      else writeFileSync(file, content);
    },
    run(script, args = [], extraEnv = {}) {
      return spawnSync('sh', [script, ...args], {
        encoding: 'utf8',
        env: { ...env, ...extraEnv },
      });
    },
    curlUrls() {
      return existsSync(curlLog)
        ? readFileSync(curlLog, 'utf8').trim().split('\n').filter(Boolean)
        : [];
    },
    restarts() {
      return existsSync(systemctlLog)
        ? readFileSync(systemctlLog, 'utf8')
            .split('\n')
            .filter((line) => line.startsWith('restart ')).length
        : 0;
    },
  };
}

test('sbc-update：只拉一份自适应主配置，通过闸后替换并备份；内容不变不重启', () => {
  const f = newFixture();
  f.setCurl('singbox-server', adaptiveConfig('new-adaptive'));
  const first = f.run(UPDATE);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(f.curlUrls(), ['http://fixture.invalid/api/file/singbox-server']);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('new-adaptive'));
  assert.equal(readFileSync(join(f.stash, 'config.adaptive.json'), 'utf8'), adaptiveConfig('new-adaptive'));
  assert.equal(existsSync(join(f.stash, 'config.ipv4.json')), false, '不再维护第二份常驻配置');
  assert.equal(existsSync(join(f.stash, 'config.dual.json')), false);
  assert.equal(f.restarts(), 1);
  assert.ok(
    readdirSync(f.cfgDir).some((name) => name.startsWith('config.json.bak.')),
    '替换前必须保留旧配置备份',
  );
  const second = f.run(UPDATE);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /配置无变化/);
  assert.equal(f.restarts(), 1, '内容不变不应重启');
});

test('sbc-update：下载/形状/节点数/auto_redirect/自适应标记/单测失败时保留旧配置', () => {
  const cases = [
    { name: '下载失败', setup: (f) => { writeFileSync(f.env.FAKE_CURL_FAIL_FILE, '1'); f.setCurl('singbox-server', adaptiveConfig()); }, env: {}, re: /下载失败/ },
    { name: 'HTML 响应', setup: (f) => f.setCurl('singbox-server', '<html>bad</html>'), env: {}, re: /不是以 \{ 开头/ },
    { name: '节点不足', setup: (f) => f.setCurl('singbox-server', withOutboundCount(adaptiveConfig(), 2)), env: {}, re: /节点数只有/ },
    { name: '缺 auto_redirect', setup: (f) => f.setCurl('singbox-server', adaptiveConfig().replace(',"auto_redirect":true', '')), env: {}, re: /没有 auto_redirect/ },
    { name: '缺自适应标记', setup: (f) => f.setCurl('singbox-server', adaptiveConfig().replace('"tag":"v6-probe"', '"tag":"plain-dns"')), env: {}, re: /没有 v6-probe/ },
    { name: 'sing-box check 失败', setup: (f) => f.setCurl('singbox-server', adaptiveConfig()), env: { FAKE_SINGBOX_FAIL: '1' }, re: /sing-box check 未通过/ },
  ];
  for (const c of cases) {
    const f = newFixture({ active: adaptiveConfig('old-keep') });
    c.setup(f);
    const r = f.run(UPDATE, [], c.env);
    assert.notEqual(r.status, 0, c.name);
    assert.match(r.stderr, c.re, c.name);
    assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('old-keep'), `${c.name} 必须保留旧配置`);
    assert.equal(f.restarts(), 0, `${c.name} 不应重启`);
  }
});

test('sbc-update：/etc/sing-box 出现额外 json 时拒绝替换', () => {
  const f = newFixture({ active: adaptiveConfig('old-keep') });
  f.setCurl('singbox-server', adaptiveConfig('new'));
  writeFileSync(join(f.cfgDir, 'extra.json'), '{}');
  const r = f.run(UPDATE);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /额外 \*\.json/);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('old-keep'));
  assert.equal(f.restarts(), 0);
});

test('sbc-update：敏感服务被静默直连时拒绝替换', () => {
  const f = newFixture({ active: adaptiveConfig('old-keep') });
  f.setCurl(
    'singbox-server',
    adaptiveConfig('bad-ai').replace(
      '"rule_set":"ai-openai","action":"route","outbound":"ai-openai"',
      '"rule_set":"ai-openai","action":"route","outbound":"DIRECT"',
    ),
  );
  const r = f.run(UPDATE);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /敏感服务/);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('old-keep'));
  assert.equal(f.restarts(), 0);
});

test('sbc-update：新配置起不来时自动回滚上一份并保留旧配置', () => {
  const f = newFixture({ active: adaptiveConfig('old-good') });
  f.setCurl('singbox-server', adaptiveConfig('new-bad'));
  writeFileSync(f.failOnce, '1');
  const r = f.run(UPDATE);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /已自动回滚/);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('old-good'));
  assert.equal(f.restarts(), 2, '失败后应回滚并再次重启');
});

test('sbc-update：MODE=ipv4 旧兼容模式只暂存自适应配置，不覆盖生效文件；sbc-switch 可切回', () => {
  const f = newFixture({ active: ipv4Config('legacy-active'), mode: 'ipv4' });
  f.setCurl('singbox-server', adaptiveConfig('new-adaptive'));
  f.setCurl('singbox-server-ipv4', ipv4Config('legacy-new'));

  const upd = f.run(UPDATE);
  assert.equal(upd.status, 0, upd.stderr);
  assert.deepEqual(f.curlUrls(), ['http://fixture.invalid/api/file/singbox-server']);
  assert.equal(readFileSync(f.cfg, 'utf8'), ipv4Config('legacy-active'), '旧兼容模式不被每日更新覆盖');
  assert.equal(readFileSync(join(f.stash, 'config.adaptive.json'), 'utf8'), adaptiveConfig('new-adaptive'));
  assert.equal(f.restarts(), 0);

  const sw = f.run(SWITCH, ['adaptive']);
  assert.equal(sw.status, 0, sw.stderr);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('new-adaptive'));
  assert.match(readFileSync(f.modeFile, 'utf8'), /MODE=adaptive/);
  assert.equal(f.restarts(), 1);

  const legacy = f.run(SWITCH, ['ipv4']);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(readFileSync(f.cfg, 'utf8'), ipv4Config('legacy-new'));
  assert.match(readFileSync(f.modeFile, 'utf8'), /MODE=ipv4/);
  assert.equal(
    f.curlUrls().filter((u) => u.includes('singbox-server-ipv4')).length,
    1,
    '旧 IPv4 入口只在显式切换时按需下载',
  );
  assert.equal(f.restarts(), 2);
});

test('sbc-switch：旧入口下载失败时沿用已有 IPv4 文件；回滚可恢复上一份配置', () => {
  const f = newFixture({ active: adaptiveConfig('active-v1'), mode: 'adaptive' });
  f.setCurl('singbox-server-ipv4', ipv4Config('legacy-v1'));
  const sw = f.run(SWITCH, ['ipv4']);
  assert.equal(sw.status, 0, sw.stderr);
  assert.equal(readFileSync(f.cfg, 'utf8'), ipv4Config('legacy-v1'));

  writeFileSync(f.env.FAKE_CURL_FAIL_FILE, '1');
  const sw2 = f.run(SWITCH, ['ipv4']);
  assert.equal(sw2.status, 0, sw2.stderr);
  assert.match(sw2.stderr, /沿用已有文件/);
  assert.equal(readFileSync(f.cfg, 'utf8'), ipv4Config('legacy-v1'));

  // 回滚：取最近一份 config.json.bak.*
  const backup = `${f.cfg}.bak.20261221-000000`;
  writeFileSync(backup, adaptiveConfig('rollback-target'));
  const rb = f.run(SWITCH, ['rollback']);
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('rollback-target'));
  assert.match(readFileSync(f.modeFile, 'utf8'), /MODE=adaptive/, '回滚后模式应与目标配置一致');
});

test('sbc-switch：切换后服务起不来会恢复切换前配置与模式', () => {
  const f = newFixture({ active: adaptiveConfig('active-good'), mode: 'adaptive' });
  f.setCurl('singbox-server-ipv4', ipv4Config('legacy-bad'));
  writeFileSync(f.failOnce, '1');
  const sw = f.run(SWITCH, ['ipv4']);
  assert.notEqual(sw.status, 0);
  assert.match(sw.stderr, /回滚到切换前/);
  assert.equal(readFileSync(f.cfg, 'utf8'), adaptiveConfig('active-good'));
  assert.match(readFileSync(f.modeFile, 'utf8'), /MODE=adaptive/);
});
