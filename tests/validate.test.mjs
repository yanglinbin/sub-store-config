import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateDist, checkSingboxReferences, checkAdaptiveInvariants } from '../build/validate.mjs';
import { loadAll } from '../build/load.mjs';
import { renderSingbox } from '../build/render-singbox.mjs';

function makeDist(
  singboxRules,
  { ruleSetFormat = 'binary' } = {},
) {
  const d = mkdtempSync(join(tmpdir(), 'ssc-v-'));
  mkdirSync(join(d, 'singbox/rules'), { recursive: true });

  writeFileSync(
    join(d, 'singbox/template.json'),
    JSON.stringify({
      outbounds: [],
      dns: {},
      route: {
        // ruleSetFormat 传 null 表示省略 format（sing-box 会按扩展名推断，合法）
        rule_set: [
          {
            type: 'remote',
            tag: 'a',
            ...(ruleSetFormat === null ? {} : { format: ruleSetFormat }),
            url: 'https://x/a.srs',
          },
        ],
        rules: singboxRules,
      },
    }),
  );
  return d;
}

test('引用一致时通过', async () => {
  const d = makeDist([{ rule_set: 'a', action: 'reject' }]);
  const r = await validateDist({ distDir: d, baseUrl: 'x', skipBinaries: true });
  assert.equal(r.ok, true);
});

test('rule_set 的 url 与 format 不匹配时报错', async () => {
  const d = makeDist([{ rule_set: 'a', action: 'reject' }], {
    ruleSetFormat: 'source', // .srs 却声明 source
  });
  const r = await validateDist({ distDir: d, baseUrl: 'x', skipBinaries: true });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes('sing-box rule_set "a" 格式不匹配')));
});

test('url 与 format 完全配套时通过', async () => {
  const d = makeDist([{ rule_set: 'a', action: 'reject' }], {
    ruleSetFormat: 'binary',
  });
  const r = await validateDist({ distDir: d, baseUrl: 'x', skipBinaries: true });
  assert.equal(r.ok, true);
});

test('sing-box 省略 format（按扩展名推断）是合法的，不误报', async () => {
  const d = makeDist([{ rule_set: 'a', action: 'reject' }], { ruleSetFormat: null });
  const r = await validateDist({ distDir: d, baseUrl: 'x', skipBinaries: true });
  assert.equal(r.ok, true, r.problems.join('; '));
});

test('显式交叉检查 sing-box 的 route/DNS/outbound 引用', () => {
  const problems = checkSingboxReferences({
    outbounds: [
      { type: 'selector', tag: 'proxies', outbounds: ['DIRECT'] },
      { type: 'direct', tag: 'DIRECT' },
    ],
    route: {
      final: 'missing-final',
      default_domain_resolver: 'missing-dns',
      rule_set: [{ tag: 'defined' }],
      rules: [
        { rule_set: 'missing-route-set', action: 'route', outbound: 'missing-outbound' },
      ],
    },
    dns: {
      servers: [{ tag: 'local-dns', domain_resolver: 'missing-helper' }],
      rules: [
        { rule_set: ['missing-dns-set'], action: 'route', server: 'missing-server' },
      ],
      final: 'missing-final-dns',
    },
  });
  assert.ok(problems.some((p) => p.includes('route.final')));
  assert.ok(problems.some((p) => p.includes('route.default_domain_resolver')));
  assert.ok(problems.some((p) => p.includes('route.rules[0].rule_set')));
  assert.ok(problems.some((p) => p.includes('route.rules[0].outbound')));
  assert.ok(problems.some((p) => p.includes('dns.servers[0].domain_resolver')));
  assert.ok(problems.some((p) => p.includes('dns.rules[0].rule_set')));
  assert.ok(problems.some((p) => p.includes('dns.rules[0].server')));
  assert.ok(problems.some((p) => p.includes('dns.final')));
});

test('自适应双栈不变量：真实模板通过；删探针/改链路本地/去掉 disable_cache 都会报错', () => {
  const cfg = JSON.parse(renderSingbox({ ...loadAll(), baseUrl: 'x' }));
  assert.deepEqual(checkAdaptiveInvariants(cfg), []);

  const noProbe = structuredClone(cfg);
  noProbe.dns.servers = noProbe.dns.servers.filter((s) => s.tag !== 'v6-probe');
  assert.ok(checkAdaptiveInvariants(noProbe).some((p) => p.includes('缺少 v6-probe')));

  const linkLocal = structuredClone(cfg);
  const gate = linkLocal.dns.rules.flatMap(r => r.rules ?? []).find(r => r.default_interface_address && r.invert);
  gate.default_interface_address = ['fe80::/10'];
  assert.ok(checkAdaptiveInvariants(linkLocal).some((p) => p.includes('2000::/3')));

  const cached = structuredClone(cfg);
  cached.dns.rules.find(r => r.server === 'v6-probe').disable_cache = false;
  assert.ok(checkAdaptiveInvariants(cached).some((p) => p.includes('disable_cache')));

  const proxiedProbe = structuredClone(cfg);
  proxiedProbe.dns.servers.find((s) => s.tag === 'v6-probe').detour = 'proxies';
  assert.ok(checkAdaptiveInvariants(proxiedProbe).some((p) => p.includes('不能 detour')));
});

test('合并后的境外 AI 规则集不能静默改为直连', () => {
  const cfg = JSON.parse(renderSingbox({ ...loadAll(), baseUrl: 'x' }));
  cfg.route.rules.find(r => r.outbound === 'ai').outbound = 'direct';
  const problems = checkSingboxReferences(cfg);
  for (const name of ['ai-openai', 'ai-claude', 'ai-gemini', 'ai-copilot']) {
    assert.ok(problems.some(p => p.includes(`敏感模块 ${name} 必须路由到 ai`)));
  }
});
