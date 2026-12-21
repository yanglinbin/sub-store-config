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
  const defs = buildGroupDefs({ names, regions, style: 'singbox', aiGroup: true });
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
  assert.equal(byName.f1tv.default, 'proxies');
  assert.equal(byName.ai.members.at(-1), 'DIRECT', 'DIRECT 只在成员末位，供手动选择');
  assert.equal(byName.f1tv.members.at(-1), 'DIRECT');
});

test('敏感服务禁止自动跨区回退', () => {
  const { modules, order } = loadAll();
  const bad = order.map((entry) =>
    entry.module === 'ai' ? { ...entry, allow_cross_region_fallback: true } : entry,
  );
  assert.ok(checkOrderInvariants(bad, modules).some((p) => p.includes('禁止自动跨区')));
  const dir = mkdtempSync(join(tmpdir(), 'ssc-failover-'));
  const file = join(dir, 'order.yaml');
  writeFileSync(
    file,
    [
      '- { module: overrides, target: proxies }',
      '- { module: ai, target: ai, allow_cross_region_fallback: true }',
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
        rule_set: [{ tag: 'ai' }, { tag: 'f1tv' }],
        rules: [
          { rule_set: 'ai', action: 'route', outbound: 'DIRECT' },
          { rule_set: 'f1tv', action: 'route', outbound: 'f1tv' },
        ],
      },
      dns: { servers: [], rules: [] },
    }),
  );
  const problems = checkSingboxReferences(cfg);
  assert.ok(problems.some((p) => p.includes('敏感模块 ai')));
  assert.equal(problems.some((p) => p.includes('敏感模块 f1tv')), false);
});
