import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAll, loadOrder } from '../build/load.mjs';
import { buildGroupDefs } from '../lib/grouping.mjs';
import { checkOrderInvariants, checkSingboxReferences } from '../build/validate.mjs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const regions = loadAll().regions;
const names = [
  '🇭🇰Hong Kong 01',
  '🇭🇰Hong Kong 02',
  '🇯🇵Japan 01',
  '🇺🇸United States 01',
];

test('地区 url-test 只含同地区节点，跨区只能手动选', () => {
  const defs = buildGroupDefs({
    names,
    regions,
    style: 'singbox',
    aiGroup: true,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  assert.deepEqual(byName['香港'].members, ['🇭🇰Hong Kong 01', '🇭🇰Hong Kong 02']);
  assert.deepEqual(byName['日本'].members, ['🇯🇵Japan 01']);
  assert.equal(byName['香港'].members.includes('🇯🇵Japan 01'), false);
  assert.equal(byName.ai.default, '美国');
  assert.equal(byName.f1tv.default, '美国');
});

test('AI/F1TV 的自动首选地区没有节点时退到 proxies，不静默 DIRECT', () => {
  const defs = buildGroupDefs({
    names: ['🇭🇰Hong Kong 01'],
    regions,
    style: 'singbox',
    aiGroup: true,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  assert.equal(byName.ai.default, 'proxies');
  assert.equal(byName.ai.members.at(-1), 'DIRECT');
  assert.equal(byName.f1tv.default, 'proxies');
  assert.equal(byName.f1tv.members.at(-1), 'DIRECT');
});

test('敏感服务禁止自动跨区回退', () => {
  const { modules, order } = loadAll();
  const bad = order.map((entry) =>
    entry.module === 'ai-openai' ? { ...entry, allow_cross_region_fallback: true } : entry,
  );
  assert.ok(checkOrderInvariants(bad, modules).some((p) => p.includes('禁止自动跨区')));
  const dir = mkdtempSync(join(tmpdir(), 'ssc-failover-'));
  const file = join(dir, 'order.yaml');
  writeFileSync(
    file,
    [
      '- { module: overrides, target: proxies }',
      '- { module: ai-openai, target: ai, allow_cross_region_fallback: true }',
      '',
    ].join('\n'),
  );
  assert.throws(() => loadOrder(file), /敏感服务/);
});

test('AI/F1TV 路由只能落到专用选择器，不能静默直连', () => {
  const cfg = JSON.parse(
    JSON.stringify({
      outbounds: [
        { type: 'selector', tag: 'ai', outbounds: ['DIRECT'] },
        { type: 'selector', tag: 'f1tv', outbounds: ['DIRECT'] },
        { type: 'direct', tag: 'DIRECT' },
      ],
      route: {
        rule_set: [{ tag: 'ai-openai' }, { tag: 'f1tv' }],
        rules: [
          { rule_set: 'ai-openai', action: 'route', outbound: 'DIRECT' },
          { rule_set: 'f1tv', action: 'route', outbound: 'f1tv' },
        ],
      },
      dns: { servers: [], rules: [] },
    }),
  );
  const problems = checkSingboxReferences(cfg);
  assert.ok(problems.some((p) => p.includes('敏感模块 ai-openai')));
  assert.equal(problems.some((p) => p.includes('敏感模块 f1tv')), false);
});

test('AI selector 只引用存在的地区组，按美国→新加坡→日本选默认，全缺时退 proxies', () => {
  const cases = [
    { names: ['🇺🇸US 01', '🇸🇬SG 01', '🇯🇵JP 01'], default: '美国', order: ['美国', '新加坡', '日本'] },
    { names: ['🇸🇬SG 01', '🇯🇵JP 01'], default: '新加坡', order: ['新加坡', '日本'] },
    { names: ['🇯🇵JP 01'], default: '日本', order: ['日本'] },
    { names: ['🇭🇰HK 01'], default: 'proxies', order: [] },
  ];
  for (const c of cases) {
    const defs = buildGroupDefs({ names: c.names, regions, style: 'singbox', aiGroup: true });
    const ai = defs.find((d) => d.name === 'ai');
    assert.equal(ai.default, c.default);
    assert.deepEqual(ai.members.slice(0, c.order.length), c.order);
    assert.equal(ai.members.includes('美国'), c.order.includes('美国'));
    assert.equal(ai.members.includes('新加坡'), c.order.includes('新加坡'));
    assert.equal(ai.members.includes('日本'), c.order.includes('日本'));
    assert.equal(ai.members.at(-1), 'DIRECT');
    assert.equal(ai.members.at(-2), 'proxies');
  }
});

test('手动选择保留：AI 成员含所有存在的地区组、proxies 和 DIRECT，默认不依赖运行时跨区', () => {
  const defs = buildGroupDefs({
    names: ['🇭🇰HK 01', '🇺🇸US 01', '🇸🇬SG 01', '🇯🇵JP 01'],
    regions,
    style: 'singbox',
    aiGroup: true,
  });
  const ai = defs.find((d) => d.name === 'ai');
  assert.deepEqual(ai.members, ['美国', '新加坡', '日本', '香港', 'proxies', 'DIRECT']);
  assert.equal(ai.default, '美国');
  assert.equal(ai.type, 'select', 'AI 必须是手动可选的 selector，不是会自动跨区的 url-test');
});

test('地区 url-test 内部仍按配置测速，但 AI selector 本身没有自动跨区成员', () => {
  const defs = buildGroupDefs({
    names: ['🇭🇰HK 01', '🇭🇰HK 02', '🇺🇸US 01', '🇸🇬SG 01', '🇯🇵JP 01'],
    regions,
    style: 'singbox',
    aiGroup: true,
  });
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));
  assert.equal(byName['香港'].type, 'urltest');
  assert.deepEqual(byName['香港'].members, ['🇭🇰HK 01', '🇭🇰HK 02']);
  assert.equal(byName.ai.type, 'select');
  assert.ok(byName.ai.members.includes('美国'));
  assert.ok(byName.ai.members.includes('新加坡'));
  assert.ok(byName.ai.members.includes('日本'));
  assert.equal(byName.ai.members.some((m) => m.startsWith('🇭🇰HK')), false);
});
