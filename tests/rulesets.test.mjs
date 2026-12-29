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
  const { files } = await writeRuleSets({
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
  assert.deepEqual(files.sort(), ['singbox/rules/a.json']);
  assert.ok(existsSync(join(distDir, 'singbox/rules/a.json')));
});

test('kind=remote 的模块不落盘、不抓取', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  const fetched = [];
  const { files } = await writeRuleSets({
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
  assert.deepEqual(files.sort(), ['singbox/rules/a.json']);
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
  const { files } = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { mixed: { behavior: 'classical', dnsDomain: true, custom: 'rules/custom/c.yaml' } },
    order: [{ module: 'mixed', target: 'direct' }],
    fetcher: fakeFetcher({}),
  });
  assert.deepEqual(files.sort(), [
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
  mkdirSync(join(distDir, 'singbox/rules'), { recursive: true });
  writeFileSync(join(distDir, 'singbox/rules/gone.json'), '{"version":3,"rules":[]}\n');
  const { builtEntries } = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { a: { behavior: 'domain', sources: ['https://x/a.txt'] } },
    order: [{ module: 'a', target: 'direct' }],
    fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN,a.com' }),
  });
  assert.equal(existsSync(join(distDir, 'singbox/rules/gone.json')), false);
});

test('builtEntries 统计的是规则条数而不是模块数', async () => {
  const root = fixture();
  const distDir = join(root, 'dist');
  const { builtEntries } = await writeRuleSets({
    rootDir: root,
    distDir,
    modules: { a: { behavior: 'domain', sources: ['https://x/a.txt'] } },
    order: [{ module: 'a', target: 'direct' }],
    fetcher: fakeFetcher({ 'https://x/a.txt': 'DOMAIN,a.com\nDOMAIN,b.com\nDOMAIN,c.com' }),
  });
  assert.equal(builtEntries, 3);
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
      { module: 'pin', target: 'direct' },
      { module: 'a', target: 'proxies' },
      { module: 'b', target: 'direct' },
    ],
    fetcher: fakeFetcher({
      'https://x/a.txt': 'DOMAIN,both.com\nDOMAIN-SUFFIX,shared.net\nDOMAIN,only-a.com',
      'https://x/b.txt': 'DOMAIN,only-b.com\nDOMAIN,both.com',
    }),
  });
  const pin = JSON.parse(readFileSync(join(distDir, 'singbox/rules/pin.json'), 'utf8'));
  assert.deepEqual(pin, { version: 3, rules: [{ domain: ['both.com'] }] });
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
  assert.deepEqual(
    JSON.parse(readFileSync(join(distDir, 'singbox/rules/lan.json'), 'utf8')).rules[0].ip_cidr,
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
    ],
  );
});

test('相邻同目标域名合并去重，跨目标、IP 与内网边界保持独立', async () => {
  const distDir = join(fixture(), 'dist');
  const domain = { behavior: 'domain', sources: ['d'] };
  const ip = { behavior: 'ipcidr', sources: ['i'] };
  const { files, builtEntries } = await writeRuleSets({
    distDir,
    modules: { a: domain, b: domain, c: domain, d: domain, ip, lancidr: ip, cn: ip },
    order: ['a', 'b', 'c', 'd', 'ip', 'lancidr', 'cn'].map(module => ({
      module, target: module === 'c' ? 'proxies' : 'direct',
    })),
    fetcher: fakeFetcher({ d: 'DOMAIN,abc.com', i: '10.0.0.0/8' }),
  });
  assert.deepEqual(files, ['a--b', 'c', 'd', 'ip', 'lancidr', 'cn'].map(tag => `singbox/rules/${tag}.json`));
  assert.equal(builtEntries, 6);
  assert.deepEqual(JSON.parse(readFileSync(join(distDir, files[0]))).rules, [{ domain: ['abc.com'] }]);
});

test('纯进程模块合并时保留防回环边界', async () => {
  const dir = fixture();
  const processModule = { behavior: 'process', sources: ['p'] };
  const { files } = await writeRuleSets({
    distDir: dir,
    modules: { a: processModule, b: processModule, 'proxy-apps': processModule },
    order: ['a', 'b', 'proxy-apps'].map(module => ({ module, target: 'direct' })),
    fetcher: fakeFetcher({ p: 'PROCESS-NAME,app.exe' }),
  });
  assert.deepEqual(files, ['singbox/rules/a--b.json', 'singbox/rules/proxy-apps.json']);
});
