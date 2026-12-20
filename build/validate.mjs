import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const execFileAsync = promisify(execFile);

const TARGET_OF_MIHOMO = { REJECT: 'reject', direct: 'direct', proxies: 'proxies', f1tv: 'f1tv' };

/** url 扩展名 → 必需的 format：客户端按 format 解析内容，配错就是启动期报错或空规则 */
const SINGBOX_FORMAT_OF_EXT = { '.srs': 'binary', '.json': 'source' };
const MIHOMO_FORMAT_OF_EXT = { '.list': 'text', '.mrs': 'mrs' };

function extensionOf(url) {
  if (typeof url !== 'string' || url === '') return '';
  const path = url.split(/[?#]/)[0];
  const dot = path.lastIndexOf('.');
  return dot === -1 ? '' : path.slice(dot).toLowerCase();
}

function checkSingboxFormats(config) {
  const problems = [];
  for (const ruleSet of config.route?.rule_set ?? []) {
    const ext = extensionOf(ruleSet?.url);
    const want = SINGBOX_FORMAT_OF_EXT[ext];
    if (!want) {
      problems.push(`sing-box rule_set "${ruleSet?.tag}" 的 url 扩展名不支持: ${ruleSet?.url}（只允许 .srs / .json）`);
      continue;
    }
    // sing-box 允许省略 format（按 url 扩展名推断），所以只在显式给出时比对
    if (ruleSet.format !== undefined && ruleSet.format !== want) {
      problems.push(`sing-box rule_set "${ruleSet.tag}" 格式不匹配: url 为 ${ext} 时 format 必须是 ${want}，实际 ${ruleSet.format}`);
    }
  }
  return problems;
}

function checkMihomoFormats(config) {
  const problems = [];
  for (const [name, provider] of Object.entries(config['rule-providers'] ?? {})) {
    const ext = extensionOf(provider?.url);
    const want = MIHOMO_FORMAT_OF_EXT[ext];
    if (!want) {
      problems.push(`mihomo rule-provider "${name}" 的 url 扩展名不支持: ${provider?.url}（只允许 .list / .mrs）`);
      continue;
    }
    if (provider.format !== want) {
      problems.push(`mihomo rule-provider "${name}" 格式不匹配: url 为 ${ext} 时 format 必须是 ${want}，实际 ${provider.format}`);
    }
  }
  return problems;
}

/** 手工交叉检查 sing-box 的 tag 引用；check 本身不会发现所有运行时缺引用。 */
export function checkSingboxReferences(config) {
  const problems = [];
  const outbounds = config.outbounds ?? [];
  const ruleSets = config.route?.rule_set ?? [];
  const dnsServers = config.dns?.servers ?? [];
  const httpClients = config.http_clients ?? [];
  const outboundTags = new Set(outbounds.map((o) => o?.tag).filter(Boolean));
  const ruleSetTags = new Set(ruleSets.map((r) => r?.tag).filter(Boolean));
  const dnsTags = new Set(dnsServers.map((s) => s?.tag).filter(Boolean));
  const httpClientTags = new Set(httpClients.map((c) => c?.tag).filter(Boolean));

  const duplicates = (values) => [...new Set(values.filter((value, i) => values.indexOf(value) !== i))];
  const reportDuplicates = (kind, values) => {
    for (const tag of duplicates(values)) problems.push(`sing-box ${kind} tag 重复: "${tag}"`);
  };
  const refs = (value) => (Array.isArray(value) ? value : value === undefined ? [] : [value]);

  reportDuplicates('outbound', outbounds.map((o) => o?.tag).filter(Boolean));
  reportDuplicates('route.rule_set', ruleSets.map((r) => r?.tag).filter(Boolean));
  reportDuplicates('dns.server', dnsServers.map((s) => s?.tag).filter(Boolean));
  reportDuplicates('http_client', httpClients.map((c) => c?.tag).filter(Boolean));

  const missing = (kind, tag) => problems.push(`sing-box ${kind} 引用了不存在的 tag "${tag}"`);
  for (const outbound of outbounds) {
    for (const member of outbound.outbounds ?? []) {
      if (!outboundTags.has(member)) missing(`outbound "${outbound.tag}" 成员`, member);
    }
  }
  if (config.route?.final && !outboundTags.has(config.route.final)) missing('route.final', config.route.final);
  if (
    config.route?.default_domain_resolver &&
    !dnsTags.has(config.route.default_domain_resolver)
  ) {
    missing('route.default_domain_resolver', config.route.default_domain_resolver);
  }
  if (config.route?.default_http_client && !httpClientTags.has(config.route.default_http_client)) {
    missing('route.default_http_client', config.route.default_http_client);
  }
  for (const [i, rule] of (config.route?.rules ?? []).entries()) {
    for (const tag of refs(rule?.rule_set)) {
      if (!ruleSetTags.has(tag)) missing(`route.rules[${i}].rule_set`, tag);
    }
    if (rule?.outbound && !outboundTags.has(rule.outbound)) missing(`route.rules[${i}].outbound`, rule.outbound);
  }
  if (config.dns?.final && !dnsTags.has(config.dns.final)) missing('dns.final', config.dns.final);
  for (const [i, server] of dnsServers.entries()) {
    if (server?.domain_resolver && !dnsTags.has(server.domain_resolver)) {
      missing(`dns.servers[${i}].domain_resolver`, server.domain_resolver);
    }
    if (server?.detour && !outboundTags.has(server.detour)) {
      missing(`dns.servers[${i}].detour`, server.detour);
    }
  }
  for (const [i, rule] of (config.dns?.rules ?? []).entries()) {
    for (const tag of refs(rule?.rule_set)) {
      if (!ruleSetTags.has(tag)) missing(`dns.rules[${i}].rule_set`, tag);
    }
    if (rule?.server && !dnsTags.has(rule.server)) missing(`dns.rules[${i}].server`, rule.server);
  }
  return problems;
}

function diffSequences(mihomoConfig, singboxConfig) {
  const problems = [];
  const a = (mihomoConfig.rules || [])
    .filter((r) => typeof r === 'string' && r.startsWith('RULE-SET,'))
    .map((r) => {
      const [, module, target] = r.split(',');
      return `${module}>${TARGET_OF_MIHOMO[target] ?? target}`;
    });
  const b = (singboxConfig.route?.rules || [])
    .filter((r) => r && r.rule_set)
    .map((r) => `${r.rule_set}>${r.action === 'reject' ? 'reject' : r.outbound}`);
  if (a.length !== b.length) {
    problems.push(`两端规则条数不一致: mihomo ${a.length} / sing-box ${b.length}`);
  }
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) problems.push(`第 ${i + 1} 条规则不一致: mihomo "${a[i]}" / sing-box "${b[i]}"`);
  }
  return problems;
}

async function compileAll(files) {
  const problems = [];
  const out = mkdtempSync(join(tmpdir(), 'ssc-srs-'));
  for (const file of files) {
    try {
      if (file.endsWith('.srs')) {
        await execFileAsync('sing-box', ['rule-set', 'decompile', file, '-o', join(out, 'x.json')]);
      } else {
        await execFileAsync('sing-box', ['rule-set', 'compile', file, '-o', join(out, 'x.srs')]);
      }
    } catch (err) {
      problems.push(`rule-set 校验失败 ${file}: ${(err.stderr || err.message || '').trim()}`);
    }
  }
  return problems;
}

async function checkTemplate(file) {
  try {
    await execFileAsync('sing-box', ['check', '-c', file]);
    return [];
  } catch (err) {
    return [`sing-box check 失败: ${(err.stderr || err.message || '').trim()}`];
  }
}

/**
 * 顺序不变量（与具体配置绑定的设计约束）：
 *  - proxy 必须排在 direct 之前：direct.txt 有裸 `cn` 通配，否则 proxy 里的 *.cn 域名会被吞成直连
 *  - 派生的 direct-pinned 必须同时排在 proxy 与 direct 之前，否则「重复项走直连」不成立
 *  - overrides 必须排第一：它是人工覆盖层，要压过所有上游规则集
 */
export function checkOrderInvariants(order, modules) {
  const problems = [];
  const idx = (name) => order.findIndex((e) => e.module === name);
  const targetOf = (name) => order.find((e) => e.module === name)?.target;

  if (idx('proxy') === -1 || idx('direct') === -1) {
    problems.push('order 必须同时包含 proxy 与 direct');
    return problems;
  }
  if (idx('proxy') > idx('direct')) {
    problems.push('proxy 必须排在 direct 之前（否则 proxy 里的 *.cn 域名会被 direct 的裸 cn 通配吞成直连）');
  }

  for (const [name, mod] of Object.entries(modules)) {
    if (!mod.derive) continue;
    const i = idx(name);
    if (i === -1) continue; // 未进 order 的模块由 loadOrder 的交叉校验报
    for (const dep of mod.derive.intersect) {
      if (idx(dep) === -1) {
        problems.push(`derive 模块 "${name}" 的来源 "${dep}" 不在 order 中`);
      } else if (i > idx(dep)) {
        problems.push(`derive 模块 "${name}" 必须排在其来源 "${dep}" 之前（否则来源先命中，派生失效）`);
      }
    }
  }

  if (idx('direct-pinned') !== -1 && targetOf('direct-pinned') !== 'direct') {
    problems.push('direct-pinned 的 target 必须是 direct');
  }
  if (idx('overrides') !== -1) {
    if (idx('overrides') !== 0) problems.push('overrides 必须是 order 的第一条');
    if (targetOf('overrides') !== 'proxies') problems.push('overrides 的 target 必须是 proxies');
  }
  return problems;
}

/**
 * 校验 dist：语义 diff（两端规则序列）+ rule_set/rule-provider 的 url↔format 一致性
 * + sing-box rule-set 可编译 + 模板可启动。
 * skipBinaries=true 时跳过 sing-box 相关检查（单测用）。
 */
export async function validateDist({ distDir = 'dist', baseUrl, skipBinaries = false } = {}) {
  const dir = resolve(distDir);
  const problems = [];
  const mihomoFile = join(dir, 'mihomo/config.yaml');
  const singboxFile = join(dir, 'singbox/template.json');

  if (!existsSync(mihomoFile)) problems.push('缺少 mihomo/config.yaml');
  if (!existsSync(singboxFile)) problems.push('缺少 singbox/template.json');
  if (existsSync(mihomoFile) && existsSync(singboxFile)) {
    const mihomoConfig = parse(readFileSync(mihomoFile, 'utf8'));
    const singboxConfig = JSON.parse(readFileSync(singboxFile, 'utf8'));
    problems.push(...diffSequences(mihomoConfig, singboxConfig));
    problems.push(...checkSingboxFormats(singboxConfig));
    problems.push(...checkSingboxReferences(singboxConfig));
    problems.push(...checkMihomoFormats(mihomoConfig));
  }

  if (!skipBinaries) {
    const rulesDir = join(dir, 'singbox/rules');
    const ruleFiles = existsSync(rulesDir)
      ? readdirSync(rulesDir)
          .filter((f) => f.endsWith('.json') || f.endsWith('.srs'))
          .map((f) => join(rulesDir, f))
      : [];
    if (ruleFiles.length === 0) problems.push('singbox/rules 下没有产物');
    problems.push(...(await compileAll(ruleFiles)));
    if (existsSync(singboxFile)) problems.push(...(await checkTemplate(singboxFile)));
    if (existsSync(join(dir, 'scripts/singbox.js')) === false) problems.push('缺少 scripts/singbox.js');
    if (existsSync(join(dir, 'scripts/mihomo.js')) === false) problems.push('缺少 scripts/mihomo.js');
  }

  return { ok: problems.length === 0, problems };
}

/** CLI：node build/validate.mjs */
if (process.argv[1] && process.argv[1].endsWith('validate.mjs')) {
  const baseUrl = process.env.BASE_URL || 'https://cdn.jsdelivr.net/gh/yanglinbin/sub-store-config@dist';
  const r = await validateDist({ distDir: 'dist', baseUrl });
  if (!r.ok) {
    for (const p of r.problems) console.error('✖', p);
    process.exitCode = 1;
  } else {
    console.log('✔ dist 校验通过');
  }
}
