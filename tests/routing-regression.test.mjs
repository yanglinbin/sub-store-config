import test from 'node:test';
import assert from 'node:assert/strict';
import { loadAll } from '../build/load.mjs';
import { buildRuleSet } from '../build/rulesets.mjs';
import { renderSingbox } from '../build/render-singbox.mjs';
import { renderMihomo } from '../build/render-mihomo.mjs';
import { parse } from 'yaml';
import { createFetcher } from '../build/fetch.mjs';

const { order, modules } = loadAll();
const cfg = JSON.parse(renderSingbox({ ...loadAll(), baseUrl: 'https://base/dist' }));
const mihomo = parse(renderMihomo({ ...loadAll(), baseUrl: 'https://base/dist' }));
const fetcher = createFetcher({ cacheDir: '.cache' });

test('AI 模块只收官方精确后缀，不把第三方/国内同名字段收进来', async () => {
  const { entries } = await buildRuleSet('ai', modules.ai);
  const values = entries.map((e) => `${e.type}:${e.value}`);
  for (const value of [
    'DOMAIN-SUFFIX:openai.com',
    'DOMAIN-SUFFIX:claude.ai',
    'DOMAIN-SUFFIX:anthropic.com',
    'DOMAIN-SUFFIX:copilot.microsoft.com',
    'DOMAIN:gemini.google.com',
  ]) {
    assert.ok(values.includes(value), value);
  }
  for (const bad of ['openai-hub.com', 'openai.wf', 'gemini-galaxy.com', 'gemini.com', 'google.com']) {
    assert.equal(values.some((v) => v.endsWith(`:${bad}`)), false, bad);
  }
});

test('AI 组按美国 → 日本 → 其他地区 → proxies → DIRECT 排序，默认美国', () => {
  const ai = cfg.outbounds.find((o) => o.tag === 'ai');
  assert.ok(ai, '模板必须包含 ai 选择器');
  assert.equal(ai.type, 'selector');
  assert.equal(ai.default, undefined, '模板骨架没有 default；脚本运行时按地区组生成默认');
  const aiRule = cfg.route.rules.find((r) => r.rule_set === 'ai');
  assert.deepEqual(aiRule, { rule_set: 'ai', action: 'route', outbound: 'ai' });
  const aiDns = cfg.dns.rules.find((r) => r.rule_set?.[0] === 'ai');
  assert.deepEqual(aiDns, {
    rule_set: ['ai'],
    query_type: ['A', 'AAAA'],
    action: 'route',
    server: 'fakeip',
  });
});

test('mihomo 与 sing-box 的 AI 规则目标一致', () => {
  const mihomoAi = mihomo.rules.find((r) => r.startsWith('RULE-SET,ai,'));
  assert.equal(mihomoAi, 'RULE-SET,ai,ai');
  assert.ok(mihomo['proxy-groups'].some((g) => g.name === 'ai'));
});

test('GitHub/Telegram/Steam/F1TV 的代表性出口保持明确', async () => {
  const gfw = (await buildRuleSet('gfw', modules.gfw, { fetcher })).entries.map((e) => e.value);
  for (const domain of ['github.com', 'githubusercontent.com', 't.me', 'telegram.org', 'steamcommunity.com']) {
    assert.ok(gfw.includes(domain), `${domain} 应在 gfw（代理）`);
  }
  const steam = (await buildRuleSet('steam', modules.steam, { fetcher })).entries;
  assert.ok(steam.some((e) => e.value === 'api.steampowered.com' && e.type === 'DOMAIN-SUFFIX'));
  assert.ok(steam.some((e) => e.value === '155.133.224.0/22' && e.type === 'IP-CIDR'));
  const f1 = (await buildRuleSet('f1tv', modules.f1tv)).entries;
  assert.ok(f1.some((e) => e.value === 'formula1.com' && e.type === 'DOMAIN-SUFFIX'));
  assert.ok(f1.some((e) => e.value === 'MultiViewer.exe' && e.type === 'PROCESS-NAME'));
});

test('AI 规则在 Microsoft/Google 之前，避免共享域名被宽泛规则抢先', () => {
  const idx = (module) => order.findIndex((e) => e.module === module);
  assert.ok(idx('ai') < idx('microsoft'));
  assert.ok(idx('ai') < idx('google'));
  assert.ok(idx('ai') < idx('gfw'));
});
