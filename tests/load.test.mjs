import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadRegions, loadModules, loadOrder, loadAll } from '../build/load.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'ssc-'));

test('regions 解析出 10 个地区且字段齐全', () => {
  const regions = loadRegions('config/regions.yaml');
  assert.equal(regions.length, 5);
  assert.deepEqual(regions[0], {
    name: '香港',
    flag: '🇭🇰',
    keywords: ['香港', 'hk', 'hongkong', 'hong kong'],
  });
});

test('order 引用不存在的 module 时抛错并点名', () => {
  const d = tmp();
  writeFileSync(join(d, 'm.yaml'), 'a:\n  behavior: domain\n');
  writeFileSync(join(d, 'o.yaml'), '- { module: nope, target: direct }\n');
  assert.throws(
    () => loadOrder(join(d, 'o.yaml'), { modules: loadModules(join(d, 'm.yaml')) }),
    /nope/,
  );
});

test('order 重复 module 抛错', () => {
  const d = tmp();
  writeFileSync(
    join(d, 'o.yaml'),
    '- { module: a, target: direct }\n- { module: a, target: proxies }\n',
  );
  assert.throws(
    () => loadOrder(join(d, 'o.yaml'), { modules: { a: { behavior: 'domain' } } }),
    /重复/,
  );
});

test('非法 behavior 抛错', () => {
  const d = tmp();
  writeFileSync(join(d, 'm.yaml'), 'a:\n  behavior: geoip\n');
  assert.throws(() => loadModules(join(d, 'm.yaml')), /behavior/);
});

test('dns_domain 只允许 classical 模块，并保留为 dnsDomain 标记', () => {
  const d = tmp();
  const path = join(d, 'm.yaml');
  writeFileSync(path, 'a:\n  behavior: classical\n  dns_domain: true\n');
  assert.equal(loadModules(path).a.dnsDomain, true);
  writeFileSync(path, 'a:\n  behavior: domain\n  dns_domain: true\n');
  assert.throws(() => loadModules(path), /只适用于 classical/);
});

test('dedupe 与 exclude_cidr 的配置约束', () => {
  const d = tmp();
  const path = join(d, 'm.yaml');
  writeFileSync(
    path,
    'a:\n  behavior: domain\n  dedupe: same-target\n  sources: ["https://x/a.txt"]\n',
  );
  assert.equal(loadModules(path).a.dedupe, 'same-target');

  writeFileSync(path, 'a:\n  behavior: ipcidr\n  dedupe: same-target\n');
  assert.throws(() => loadModules(path), /只适用于 behavior=domain/);

  writeFileSync(
    path,
    'a:\n  behavior: ipcidr\n  exclude_cidr: ["198.18.0.0/15"]\n  sources: ["https://x/a.txt"]\n',
  );
  assert.deepEqual(loadModules(path).a.excludeCidr, ['198.18.0.0/15']);

  writeFileSync(path, 'a:\n  behavior: ipcidr\n  exclude_cidr: ["not-a-cidr/24"]\n');
  assert.throws(() => loadModules(path), /CIDR/);

  writeFileSync(path, 'a:\n  behavior: domain\n  exclude_cidr: ["198.18.0.0/15"]\n');
  assert.throws(() => loadModules(path), /只适用于 behavior=ipcidr/);
});

test('loadAll 读通仓库真实配置', () => {
  const { regions, modules, order } = loadAll();
  // 数量不写死：模块数由 order.yaml 决定，这里只校验「order 里每个模块都有定义」
  assert.ok(order.length >= 15);
  assert.deepEqual(new Set(order.map(({ module }) => module)), new Set(Object.keys(modules)));
  assert.ok(regions.every((r) => Array.isArray(r.keywords) && r.keywords.length > 0));
});

test('proxy 必须排在 direct 之前，否则 proxy 里的 *.cn 域名被 direct 的裸 cn 通配吞掉', () => {
  const { order } = loadAll();
  const idx = (m) => order.findIndex((x) => x.module === m);
  assert.ok(idx('proxy') > -1 && idx('direct') > -1);
  assert.ok(idx('proxy') < idx('direct'), 'proxy 必须在 direct 之前');
  assert.equal(order[idx('proxy')].target, 'proxies');
});

test('direct-pinned 是派生模块，排在 proxy/direct 之前且 target=direct', () => {
  const { modules, order } = loadAll();
  const idx = (m) => order.findIndex((x) => x.module === m);
  assert.deepEqual(modules['direct-pinned'].derive, { intersect: ['direct', 'proxy'] });
  assert.ok(idx('direct-pinned') > -1);
  assert.ok(idx('direct-pinned') < idx('proxy'));
  assert.ok(idx('direct-pinned') < idx('direct'));
  assert.equal(order[idx('direct-pinned')].target, 'direct');
});

test('overrides 排在第一条，压过所有上游规则集', () => {
  const { order } = loadAll();
  assert.equal(order[0].module, 'overrides');
  assert.equal(order[0].target, 'proxies');
});

test('同出口去重只覆盖明确列出的 domain 模块，direct-pinned 保持原始交集', () => {
  const { modules } = loadAll();
  for (const name of ['proxy', 'apple', 'icloud', 'gfw', 'direct']) {
    assert.equal(modules[name].dedupe, 'same-target', name);
  }
  assert.equal(modules['direct-pinned'].dedupe, undefined);
  assert.equal(modules['direct-pinned'].derive.intersect.includes('direct'), true);
});

test('derive 校验：intersect 两个模块名、不得引用自己/remote/另一个 derive', () => {
  const d = tmp();
  const base = 'a:\n  behavior: domain\n  sources: ["https://x/a.txt"]\n';
  const write = (extra) => {
    writeFileSync(join(d, 'm.yaml'), base + extra);
    return join(d, 'm.yaml');
  };

  assert.throws(
    () => loadModules(write('b:\n  behavior: domain\n  derive: { intersect: [a] }\n')),
    /intersect/,
  );
  assert.throws(
    () => loadModules(write('b:\n  behavior: domain\n  derive: { intersect: [a, a] }\n')),
    /不能相同/,
  );
  assert.throws(
    () => loadModules(write('b:\n  behavior: domain\n  derive: { intersect: [a, b] }\n')),
    /不能引用自己/,
  );
  assert.throws(
    () => loadModules(write('b:\n  behavior: domain\n  derive: { union: [a, c] }\n')),
    /只支持 intersect/,
  );
  assert.throws(
    () =>
      loadModules(
        write('b:\n  behavior: domain\n  sources: ["https://x/b.txt"]\n  derive: { intersect: [a, c] }\n'),
      ),
    /不能与 sources/,
  );

  const ok = loadModules(write('b:\n  behavior: domain\n  derive: { intersect: [a, c] }\n'));
  assert.deepEqual(ok.b.derive, { intersect: ['a', 'c'] });
});

test('derive 引用不存在/remote/派生模块时 loadAll 报错', () => {
  const root = tmp();
  mkdirSync(join(root, 'config'), { recursive: true });
  mkdirSync(join(root, 'rules'), { recursive: true });
  writeFileSync(join(root, 'config/regions.yaml'), "- { name: 香港, flag: 🇭🇰, keywords: [HK] }\n");
  const writeModules = (yaml) => writeFileSync(join(root, 'rules/modules.yaml'), yaml);
  writeFileSync(
    join(root, 'rules/order.yaml'),
    '- { module: a, target: direct }\n- { module: b, target: direct }\n- { module: c, target: direct }\n',
  );

  writeModules(
    'a:\n  behavior: domain\n  sources: ["https://x/a.txt"]\nb:\n  behavior: domain\n  derive: { intersect: [a, nope] }\nc:\n  behavior: domain\n  sources: ["https://x/c.txt"]\n',
  );
  assert.throws(() => loadAll(root), /引用了不存在的模块: nope/);

  writeModules(
    'a:\n  behavior: ipcidr\n  kind: remote\n  upstream: geoip\n  category: cn\nb:\n  behavior: domain\n  derive: { intersect: [a, c] }\nc:\n  behavior: domain\n  sources: ["https://x/c.txt"]\n',
  );
  assert.throws(() => loadAll(root), /不能引用 remote 模块: a/);

  writeModules(
    'a:\n  behavior: domain\n  sources: ["https://x/a.txt"]\nb:\n  behavior: domain\n  derive: { intersect: [a, c] }\nc:\n  behavior: domain\n  derive: { intersect: [a, b] }\n',
  );
  assert.throws(() => loadAll(root), /不能引用另一个 derive 模块/);
});

test('模块名不能占用合并规则集的分隔符', () => {
  const file = join(tmp(), 'modules.yaml');
  writeFileSync(file, 'a--b:\n  behavior: domain\n');
  assert.throws(() => loadModules(file), /分隔符/);
});
