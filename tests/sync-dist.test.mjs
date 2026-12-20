import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const SCRIPT = resolve('server/sbc-sync-dist.sh');
const BASE = 'https://rules.example.invalid/sbc';

function git(args, cwd) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function createRemote(mutate = () => {}) {
  const root = mkdtempSync(join(tmpdir(), 'ssc-sync-'));
  const work = join(root, 'remote');
  mkdirSync(join(work, 'singbox/rules'), { recursive: true });
  git(['init', '-q'], work);
  git(['checkout', '-q', '-b', 'dist'], work);

  const refs = Array.from(
    { length: 15 },
    (_, index) => `${BASE}/singbox/rules/r${String(index).padStart(2, '0')}.srs`,
  );
  for (let index = 0; index < 15; index++) {
    writeFileSync(
      join(work, `singbox/rules/r${String(index).padStart(2, '0')}.srs`),
      'SRS-fixture',
    );
  }
  writeFileSync(
    join(work, 'build-info.json'),
    JSON.stringify({
      baseUrl: BASE,
      counts: { remoteModules: 0, builtModules: 15 },
    }),
  );
  mutate({ work, refs, root });
  writeFileSync(
    join(work, 'singbox/template.json'),
    JSON.stringify({
      route: {
        rule_set: refs.map((url, index) => ({
          type: 'remote',
          tag: `r${String(index).padStart(2, '0')}`,
          format: 'binary',
          url,
        })),
      },
    }),
  );
  git(['add', '-A'], work);
  git(
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture'],
    work,
  );

  const src = join(root, 'src');
  const dest = join(root, 'dest');
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, 'keep.txt'), 'old version');
  return { root, remote: work, src, dest };
}

function runSync(fixture, extraEnv = {}) {
  return spawnSync('sh', [SCRIPT], {
    encoding: 'utf8',
    env: {
      ...process.env,
      REPO: fixture.remote,
      BR: 'dist',
      SRC: fixture.src,
      DEST: fixture.dest,
      ...extraEnv,
    },
  });
}

function assertOldVersionKept(fixture) {
  assert.equal(existsSync(join(fixture.dest, 'keep.txt')), true);
  assert.equal(existsSync(join(fixture.dest, 'singbox/template.json')), false);
}

test('sbc-sync-dist：模板引用的规则全部存在时正常同步', () => {
  const fixture = createRemote();
  const result = runSync(fixture);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /15 个模板引用已校验/);
  assert.equal(existsSync(join(fixture.dest, 'singbox/template.json')), true);
  assert.equal(existsSync(join(fixture.dest, 'singbox/rules/r00.srs')), true);
  assert.equal(existsSync(join(fixture.dest, 'keep.txt')), false, '--delete 应清掉旧产物');
});

test('sbc-sync-dist：模板引用缺失文件时失败并保留旧版', () => {
  const fixture = createRemote(({ refs }) => {
    refs.push(`${BASE}/singbox/rules/missing.srs`);
  });
  const result = runSync(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /引用的规则文件缺失: singbox\/rules\/missing\.srs/);
  assertOldVersionKept(fixture);
});

test('sbc-sync-dist：模板引用空文件时失败并保留旧版', () => {
  const fixture = createRemote(({ work }) => {
    writeFileSync(join(work, 'singbox/rules/r07.srs'), '');
  });
  const result = runSync(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /引用的规则文件为空: singbox\/rules\/r07\.srs/);
  assertOldVersionKept(fixture);
});

test('sbc-sync-dist：模板引用路径穿越时失败并保留旧版', () => {
  const fixture = createRemote(({ refs }) => {
    refs[3] = `${BASE}/singbox/rules/../outside.srs`;
  });
  const result = runSync(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /模板规则路径异常/);
  assertOldVersionKept(fixture);
});

test('sbc-sync-dist：模板引用符号链接时失败并保留旧版', () => {
  const fixture = createRemote(({ work, refs, root }) => {
    const outside = join(root, 'outside.srs');
    writeFileSync(outside, 'SRS-fixture');
    symlinkSync(outside, join(work, 'singbox/rules/linked.srs'));
    refs.push(`${BASE}/singbox/rules/linked.srs`);
  });
  const result = runSync(fixture);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /不能是符号链接: singbox\/rules\/linked\.srs/);
  assertOldVersionKept(fixture);
});
