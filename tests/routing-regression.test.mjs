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
  const { entries } = await buildRuleSet('ai-openai', modules['ai-openai']);
  const values = entries.map((e) => `${e.type}:${e.value}`);
  for (const value of ['DOMAIN-SUFFIX:openai.com', 'DOMAIN-SUFFIX:chatgpt.com']) {
    assert.ok(values.includes(value), value);
  }
  for (const bad of ['openai-hub.com', 'openai.wf', 'openailab.com']) {
    assert.equal(values.some((v) => v.endsWith(`:${bad}`)), false, bad);
  }
  const claude = (await buildRuleSet('ai-claude', modules['ai-claude'])).entries.map((e) => e.value);
  assert.ok(claude.includes('claude.ai'));
  assert.ok(claude.includes('anthropic.com'));
  const gemini = (await buildRuleSet('ai-gemini', modules['ai-gemini'])).entries;
  assert.ok(gemini.some((e) => e.type === 'DOMAIN' && e.value === 'gemini.google.com'));
  assert.equal(gemini.some((e) => e.value === 'gemini.com' || e.value === 'google.com'), false);
  const copilot = (await buildRuleSet('ai-copilot', modules['ai-copilot'])).entries.map((e) => e.value);
  assert.ok(copilot.includes('copilot.microsoft.com'));
  assert.equal(copilot.includes('microsoft.com'), false);
});

test('四个 AI 服务模块共用 ai 选择器，模板骨架默认 DIRECT，DNS 走专用模块', () => {
  for (const name of ['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot']) {
    const aiRule = cfg.route.rules.find((r) => r.rule_set === name);
    assert.deepEqual(aiRule, { rule_set: name, action: 'route', outbound: 'ai' });
    const aiDns = cfg.dns.rules.find((r) => r.rule_set?.[0] === name);
    assert.deepEqual(aiDns, {
      rule_set: [name],
      query_type: ['A', 'AAAA'],
      action: 'route',
      server: 'fakeip',
    });
  }
  const ai = cfg.outbounds.find((o) => o.tag === 'ai');
  assert.ok(ai, '模板必须包含 ai 选择器');
  assert.equal(ai.type, 'selector');
  assert.equal(ai.default, undefined, '模板骨架没有 default；脚本运行时按地区组生成默认');
  const cn = cfg.route.rules.find((r) => r.rule_set === 'ai-cn');
  assert.deepEqual(cn, { rule_set: 'ai-cn', action: 'route', outbound: 'direct' });
});

test('mihomo 与 sing-box 的 AI 规则目标一致', () => {
  for (const name of ['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot']) {
    const mihomoAi = mihomo.rules.find((r) => r.startsWith(`RULE-SET,${name},`));
    assert.equal(mihomoAi, `RULE-SET,${name},ai`);
  }
  assert.ok(mihomo['proxy-groups'].some((g) => g.name === 'ai'));
  assert.ok(mihomo.rules.includes('RULE-SET,ai-cn,direct'));
});

test('四类 AI 流量都进入同一个 ai selector，DNS 一致且不扩大共享域', async () => {
  const domains = [
    ['ai-openai', 'api.openai.com'],
    ['ai-claude', 'api.anthropic.com'],
    ['ai-gemini', 'gemini.google.com'],
    ['ai-copilot', 'api.githubcopilot.com'],
  ];
  for (const [module, domain] of domains) {
    const route = cfg.route.rules.find((r) => r.rule_set === module);
    assert.deepEqual(route, { rule_set: module, action: 'route', outbound: 'ai' });
    const dns = cfg.dns.rules.find((r) => r.rule_set?.[0] === module);
    assert.deepEqual(dns, {
      rule_set: [module],
      query_type: ['A', 'AAAA'],
      action: 'route',
      server: 'fakeip',
    });
    const entries = (await buildRuleSet(module, modules[module])).entries.map((e) => e.value);
    assert.ok(entries.some((value) => domain === value || domain.endsWith(`.${value}`)), `${module}: ${domain}`);
  }
  for (const bad of ['google.com', 'microsoft.com', 'github.com', 'openai-hub.com']) {
    const aiEntries = (
      await Promise.all(
        ['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot'].map((m) => buildRuleSet(m, modules[m])),
      )
    )
      .flatMap((r) => r.entries)
      .map((e) => e.value);
    assert.equal(aiEntries.includes(bad), false, bad);
  }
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
  for (const name of ['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot', 'ai-cn']) {
    assert.ok(idx(name) < idx('microsoft'));
    assert.ok(idx(name) < idx('google'));
    assert.ok(idx(name) < idx('gfw'));
  }
});

test('国内 AI API 仍直连，且与四个境外 AI 组共享 DNS/route 边界', () => {
  const cnRoute = cfg.route.rules.find((r) => r.rule_set === 'ai-cn');
  assert.deepEqual(cnRoute, { rule_set: 'ai-cn', action: 'route', outbound: 'direct' });
  const cnDns = cfg.dns.rules.filter((r) => r.rule_set?.[0] === 'ai-cn');
  assert.equal(cnDns.length, 3, '国内 AI 应走 directDnsRules 的 evaluate/respond/route 链');
  assert.equal(cnDns[0].server, 'local-dns');
  assert.equal(cnDns[2].server, 'local-dns-2');
  const overseas = cfg.dns.rules.filter((r) => /^ai-(openai|claude|gemini|copilot)$/.test(r.rule_set?.[0] ?? ''));
  assert.equal(overseas.length, 4);
  assert.ok(overseas.every((r) => r.server === 'fakeip' && r.query_type.join(',') === 'A,AAAA'));
});
