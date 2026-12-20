import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRuleSet, writeRuleSets } from '../build/rulesets.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'ssc-rs-'));
  mkdirSync(join(root, 'rules/custom'), { recursive: true });
  writeFileSync(join(root, 'rules/custom/c.yaml'), 'domain_suffix:\n  - custom.com\n');
  return root;
}
const fakeFetcher = (map) => ({
  get: async (u) => {
    if (!(u in map)) throw new Error('no ' + u);
    return map[u];
  },
});

test('sources + custom 合并并去重', async () => {
  const root = fixture();
  const { entries } = await buildRuleSet(
    'm',
    { behavior: 'domain', sources: ['https://x/a.txt'], custom: 'rules/custom/c.yaml' },
    {
      rootDir: root,
      fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN-SUFFIX,custom.com\nDOMAIN,a.com' }),
    },
  );
  assert.deepEqual(
    entries.map((e) => `${e.type}:${e.value}`),
    ['DOMAIN-SUFFIX:custom.com', 'DOMAIN:a.com'],
  );
});

test('domain 模块里 custom 写了 ip_cidr 直接失败', async () => {
  const root = fixture();
  writeFileSync(join(root, 'rules/custom/c.yaml'), 'ip_cidr:\n  - 1.1.1.1/32\n');
  await assert.rejects(
    () =>
      buildRuleSet(
        'm',
        { behavior: 'domain', custom: 'rules/custom/c.yaml' },
        { rootDir: root, fetcher: fakeFetcher({}) },
      ),
    /ip_cidr/,
  );
});

test('writeRuleSets 只产出 order 里列出的模块', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  const files = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      a: { behavior: 'domain', sources: ['https://x/a.txt'] },
      b: { behavior: 'ipcidr', sources: ['https://x/b.txt'] },
    },
    order: [{ module: 'a', target: 'direct' }],
    fetcher: fakeFetcher({
      'https://x/a.txt': 'DOMAIN,a.com',
      'https://x/b.txt': 'IP-CIDR,1.1.1.0/24',
    }),
  });
  assert.deepEqual(files.sort(), ['mihomo/rules/a.list', 'singbox/rules/a.json']);
  assert.ok(existsSync(join(distDir, 'singbox/rules/a.json')));
  assert.equal(
    readFileSync(join(distDir, 'mihomo/rules/a.list'), 'utf8'),
    'a.com' + String.fromCharCode(10),
  );
});

test('kind=remote 的模块不落盘、不抓取', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  const fetched = [];
  const files = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      alias: { kind: 'remote', behavior: 'ipcidr', category: 'cn' },
      a: { behavior: 'domain', sources: ['https://x/a.txt'] },
    },
    order: [
      { module: 'alias', target: 'direct' },
      { module: 'a', target: 'direct' },
    ],
    fetcher: { get: async (u) => { fetched.push(u); return 'DOMAIN,a.com'; } },
  });
  assert.deepEqual(files.sort(), ['mihomo/rules/a.list', 'singbox/rules/a.json']);
  assert.deepEqual(fetched, ['https://x/a.txt']);
  assert.equal(existsSync(join(distDir, 'singbox/rules/alias.json')), false);
});

test('十万条级别的上游文件不爆栈（reject.txt 实测 20 万条）', async () => {
  const root = fixture();
  const big = Array.from({ length: 200_000 }, (_, i) => `DOMAIN-SUFFIX,d${i}.example.com`).join('\n');
  const { entries } = await buildRuleSet(
    'big',
    { behavior: 'domain', sources: ['https://x/big.txt'] },
    { rootDir: root, fetcher: fakeFetcher({ 'https://x/big.txt': 'payload:\n  - ' + big.split('\n').join('\n  - ') }) },
  );
  assert.equal(entries.length, 200_000);
});

test('写出的 .list 是 text 格式（一行一条），条目形态与 behavior 匹配', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      d: { behavior: 'domain', sources: ['https://x/d.txt'] },
      i: { behavior: 'ipcidr', sources: ['https://x/i.txt'] },
      c: { behavior: 'classical', sources: ['https://x/c.txt'] },
    },
    order: [
      { module: 'd', target: 'direct' },
      { module: 'i', target: 'direct' },
      { module: 'c', target: 'direct' },
    ],
    fetcher: fakeFetcher({
      'https://x/d.txt': 'payload:\n  - DOMAIN-SUFFIX,a.com\n',
      'https://x/i.txt': 'payload:\n  - 1.1.1.0/24\n',
      'https://x/c.txt': 'payload:\n  - PROCESS-NAME,x.exe\n',
    }),
  });
  // text 格式：一行一条，无 YAML 包装
  const read = (m) =>
    readFileSync(join(distDir, `mihomo/rules/${m}.list`), 'utf8').trimEnd().split(String.fromCharCode(10));
  assert.deepEqual(read('d'), ['+.a.com']);
  assert.deepEqual(read('i'), ['1.1.1.0/24']);
  assert.deepEqual(read('c'), ['PROCESS-NAME,x.exe']);
});

test('dns_domain 从 classical 规则派生纯域名视图，不把 IP/进程条件带入 DNS', async () => {
  const root = fixture();
  writeFileSync(
    join(root, 'rules/custom/c.yaml'),
    [
      'domain_keyword:',
      '  - office',
      'domain_suffix:',
      '  - microsoft.com',
      'ip_cidr:',
      '  - 192.0.2.0/24',
      'process_name:',
      '  - client.exe',
      '',
    ].join('\n'),
  );
  const distDir = join(root, 'dist');
  const files = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { mixed: { behavior: 'classical', dnsDomain: true, custom: 'rules/custom/c.yaml' } },
    order: [{ module: 'mixed', target: 'direct' }],
    fetcher: fakeFetcher({}),
  });
  assert.deepEqual(files.sort(), [
    'mihomo/rules/mixed.list',
    'singbox/rules/mixed-dns.json',
    'singbox/rules/mixed.json',
  ]);
  const dnsOnly = JSON.parse(readFileSync(join(distDir, 'singbox/rules/mixed-dns.json'), 'utf8'));
  assert.deepEqual(dnsOnly, {
    version: 3,
    rules: [
      { domain_suffix: ['microsoft.com'] },
      { domain_keyword: ['office'] },
    ],
  });
  assert.equal(JSON.stringify(dnsOnly).includes('ip_cidr'), false);
  assert.equal(JSON.stringify(dnsOnly).includes('process_name'), false);
  const mixed = JSON.parse(readFileSync(join(distDir, 'singbox/rules/mixed.json'), 'utf8'));
  assert.ok(mixed.rules.some((r) => r.ip_cidr));
  assert.ok(mixed.rules.some((r) => r.process_name));
});

test('重建时清掉 dist 里的孤儿产物', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  mkdirSync(join(distDir, 'mihomo/rules'), { recursive: true });
  mkdirSync(join(distDir, 'singbox/rules'), { recursive: true });
  writeFileSync(join(distDir, 'mihomo/rules/gone.list'), 'payload:\n  - x\n');
  writeFileSync(join(distDir, 'singbox/rules/gone.json'), '{"version":3,"rules":[]}\n');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { a: { behavior: 'domain', sources: ['https://x/a.txt'] } },
    order: [{ module: 'a', target: 'direct' }],
    fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN,a.com' }),
  });
  assert.equal(existsSync(join(distDir, 'mihomo/rules/gone.list')), false);
  assert.equal(existsSync(join(distDir, 'singbox/rules/gone.json')), false);
});

test('countEntries 统计的是规则条数而不是模块数', async () => {
  const { countEntries } = await import('../build/rulesets.mjs');
  const root = fixture();
  const distDir = join(root, 'dist');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { a: { behavior: 'domain', sources: ['https://x/a.txt'] } },
    order: [{ module: 'a', target: 'direct' }],
    fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN,a.com\nDOMAIN,b.com\nDOMAIN,c.com' }),
  });
  assert.equal(countEntries(distDir), 3);
});

test('derive 模块 = 两个来源模块按 type+value 的交集', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      a: { behavior: 'domain', sources: ['https://x/a.txt'] },
      b: { behavior: 'domain', sources: ['https://x/b.txt'] },
      pin: { behavior: 'domain', derive: { intersect: ['a', 'b'] } },
    },
    order: [
      { module: 'a', target: 'direct' },
      { module: 'pin', target: 'direct' },
      { module: 'b', target: 'proxies' },
    ],
    fetcher: fakeFetcher({
      'https://x/a.txt': 'DOMAIN,both.com\nDOMAIN-SUFFIX,shared.net\nDOMAIN,only-a.com',
      'https://x/b.txt': 'DOMAIN,only-b.com\nDOMAIN,both.com',
    }),
  });
  const pin = JSON.parse(readFileSync(join(distDir, 'singbox/rules/pin.json'), 'utf8'));
  assert.deepEqual(pin, { version: 3, rules: [{ domain: ['both.com'] }] });
  // 类型不同不算重复：a 的 DOMAIN-SUFFIX,shared.net 在 b 里没有同类型条目
  const list = readFileSync(join(distDir, 'mihomo/rules/pin.list'), 'utf8');
  assert.equal(list, 'both.com\n');
});

test('derive 模块的来源缺失时点名报错', async () => {
  const root = fixture();
  await assert.rejects(
    () =>
      writeRuleSets({
        rootDir: root,
        distDir: join(root, 'dist'),
        modules: {
          a: { behavior: 'domain', sources: ['https://x/a.txt'] },
          pin: { behavior: 'domain', derive: { intersect: ['a', 'gone'] } },
        },
        order: [
          { module: 'a', target: 'direct' },
          { module: 'pin', target: 'direct' },
        ],
        fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN,a.com' }),
      }),
    /"gone" 没有构建产物/,
  );
});

test('buildRuleSet 直接调用 derive 模块时报错（必须先构建来源）', async () => {
  await assert.rejects(
    () => buildRuleSet('pin', { behavior: 'domain', derive: { intersect: ['a', 'b'] } }, { fetcher: fakeFetcher({}) }),
    /derive/,
  );
});

test('proxy 同出口去重在 derive 之后执行，direct-pinned 仍保留原始交集', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      gfw: { behavior: 'domain', sources: ['https://x/gfw.txt'] },
      direct: { behavior: 'domain', sources: ['https://x/direct.txt'] },
      proxy: {
        behavior: 'domain',
        dedupe: 'same-target',
        sources: ['https://x/proxy.txt'],
      },
      'direct-pinned': { behavior: 'domain', derive: { intersect: ['direct', 'proxy'] } },
    },
    order: [
      { module: 'gfw', target: 'proxies' },
      { module: 'direct-pinned', target: 'direct' },
      { module: 'proxy', target: 'proxies' },
      { module: 'direct', target: 'direct' },
    ],
    fetcher: fakeFetcher({
      'https://x/gfw.txt': 'DOMAIN-SUFFIX,shared.com\nDOMAIN-SUFFIX,only-gfw.com',
      'https://x/direct.txt': 'DOMAIN-SUFFIX,shared.com\nDOMAIN-SUFFIX,direct-only.com',
      'https://x/proxy.txt': [
        'DOMAIN-SUFFIX,shared.com',
        'DOMAIN-SUFFIX,sub.only-gfw.com',
        'DOMAIN-SUFFIX,keep.com',
        'DOMAIN-SUFFIX,deep.keep.com',
        'DOMAIN-SUFFIX,badkeep.com',
      ].join('\n'),
    }),
  });

  const pinned = JSON.parse(readFileSync(join(distDir, 'singbox/rules/direct-pinned.json'), 'utf8'));
  assert.deepEqual(pinned, { version: 3, rules: [{ domain_suffix: ['shared.com'] }] });

  const proxyJson = JSON.parse(readFileSync(join(distDir, 'singbox/rules/proxy.json'), 'utf8'));
  assert.deepEqual(proxyJson.rules[0].domain_suffix, ['keep.com', 'badkeep.com']);
  assert.equal(
    readFileSync(join(distDir, 'mihomo/rules/proxy.list'), 'utf8'),
    '+.keep.com\n+.badkeep.com\n',
  );
});

test('exclude_cidr 在写出前拆分 lancidr，普通局域网条目保留', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  await writeRuleSets({
    rootDir: root,
    distDir,
    modules: {
      lan: {
        behavior: 'ipcidr',
        excludeCidr: ['198.18.0.0/15', 'fc00::/18'],
        sources: ['https://x/lan.txt'],
      },
    },
    order: [{ module: 'lan', target: 'direct' }],
    fetcher: fakeFetcher({
      'https://x/lan.txt': [
        '192.168.0.0/16',
        '198.18.0.0/15',
        'fc00::/7',
        'fd12::/16',
      ].join('\n'),
    }),
  });
  assert.equal(
    readFileSync(join(distDir, 'mihomo/rules/lan.list'), 'utf8'),
    [
      '192.168.0.0/16',
      'fc00:4000::/18',
      'fc00:8000::/17',
      'fc01::/16',
      'fc02::/15',
      'fc04::/14',
      'fc08::/13',
      'fc10::/12',
      'fc20::/11',
      'fc40::/10',
      'fc80::/9',
      'fd00::/8',
      'fd12::/16',
      '',
    ].join('\n'),
  );
});
