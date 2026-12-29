import { mergeOrder } from './merge-order.mjs';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { parseClashText, normalizeCustom, dedupe, toHeadless } from './parse.mjs';
import { excludeIpCidrEntries } from './cidr.mjs';
import { dedupeDomainEntries } from './domain-dedupe.mjs';

/** behavior → 无类型纯值的默认 clash 类型（geoip 的 text/*.txt 是裸 CIDR） */
const DEFAULT_TYPE_OF = { domain: 'DOMAIN', ipcidr: 'IP-CIDR', process: 'PROCESS-NAME', classical: 'DOMAIN' };
const DNS_DOMAIN_TYPES = new Set(['DOMAIN', 'DOMAIN-SUFFIX', 'DOMAIN-KEYWORD', 'DOMAIN-REGEX']);

/** 从 mixed/classical 规则中提取纯域名视图，供 DNS 规则引用，避免 IP/进程条件进入 DNS 匹配。 */
export function toDnsDomainRuleSet(entries) {
  const domainEntries = entries.filter(({ type }) => DNS_DOMAIN_TYPES.has(type));
  if (domainEntries.length === 0) {
    throw new Error('dns_domain 模块没有可投影的域名字段');
  }
  return toHeadless(domainEntries);
}

/**
 * 合成单个模块的条目：上游 sources（按顺序）+ 自定义 custom，最后去重。
 * 返回 { name, behavior, entries }。
 */
export async function buildRuleSet(name, mod, { rootDir = process.cwd(), fetcher } = {}) {
  if (mod.kind === 'remote') {
    throw new Error(`module "${name}" 是 kind=remote，不应调用 buildRuleSet`);
  }
  if (mod.derive) {
    throw new Error(`module "${name}" 是 derive 模块，需要先构建其来源模块`);
  }
  const at = (p) => (isAbsolute(p) ? p : resolve(rootDir, p));
  const defaultType = DEFAULT_TYPE_OF[mod.behavior];
  if (!defaultType) throw new Error(`module "${name}" 的 behavior 非法: ${mod.behavior}`);

  // 不用展开运算符：上游单文件可达 20 万条，push(...arr) 会爆栈
  const collected = [];
  const addAll = (entries) => {
    for (const entry of entries) collected.push(entry);
  };
  for (const url of mod.sources ?? []) {
    const text = await fetcher.get(url);
    addAll(parseClashText(text, { defaultType }));
  }
  if (mod.custom) {
    const obj = parse(readFileSync(at(mod.custom), 'utf8'));
    addAll(normalizeCustom(obj, mod.behavior));
  }
  let entries = dedupe(collected);
  if (mod.excludeCidr) entries = excludeIpCidrEntries(entries, mod.excludeCidr);
  return { name, behavior: mod.behavior, entries: dedupe(entries) };
}

export async function writeRuleSets({
  modules,
  order,
  rootDir = process.cwd(),
  distDir = 'dist',
  fetcher,
}) {
  const dist = isAbsolute(distDir) ? distDir : resolve(rootDir, distDir);
  const jsonDir = join(dist, 'singbox/rules');
  // 先清掉上一次的产物，避免 order 删模块后留下孤儿文件
  rmSync(jsonDir, { recursive: true, force: true });
  mkdirSync(jsonDir, { recursive: true });

  const written = [];
  const done = new Set();

  // 第一趟：构建所有实体模块（sources / custom），derive 模块留到第二趟
  const built = new Map();
  for (const entry of order) {
    if (done.has(entry.module)) continue;
    done.add(entry.module);
    const mod = modules[entry.module];
    if (!mod) throw new Error(`order 引用了不存在的模块: ${entry.module}`);
    if (mod.kind === 'remote') continue; // IP 类直接引官方产物，不落盘
    if (mod.derive) continue;
    built.set(entry.module, await buildRuleSet(entry.module, mod, { rootDir, fetcher }));
  }

  // 第二趟：derive 模块从已构建的来源模块做集合运算
  for (const [name, mod] of Object.entries(modules)) {
    if (!mod.derive) continue;
    const [left, right] = mod.derive.intersect;
    const a = built.get(left);
    const b = built.get(right);
    if (!a) throw new Error(`derive 模块 "${name}" 的来源 "${left}" 没有构建产物（必须是本仓库的实体模块且在 order 中）`);
    if (!b) throw new Error(`derive 模块 "${name}" 的来源 "${right}" 没有构建产物（必须是本仓库的实体模块且在 order 中）`);
    const keyOf = (e) => `${e.type} ${e.value}`;
    const inRight = new Set(b.entries.map(keyOf));
    built.set(name, { name, behavior: mod.behavior, entries: a.entries.filter((e) => inRight.has(keyOf(e))) });
  }

  // 第三趟：同出口去重。dedupe 必须晚于 derive，确保 direct-pinned 仍从原始
  // direct/proxy 计算交集；去重只移除可证明会被前面同出口 DOMAIN/SUFFIX 覆盖的条目。
  const earlierByTarget = new Map();
  for (const { module, target } of order) {
    const ruleSet = built.get(module);
    if (!ruleSet) continue;
    if (modules[module].dedupe === 'same-target') {
      const earlier = earlierByTarget.get(target) ?? [];
      const { entries } = dedupeDomainEntries(ruleSet.entries, earlier);
      built.set(module, { ...ruleSet, entries });
    }
    const current = built.get(module).entries;
    const previous = earlierByTarget.get(target) ?? [];
    earlierByTarget.set(target, previous.concat(current));
  }

  let builtEntries = 0;
  for (const entry of mergeOrder(order, modules)) {
    if (written.includes(`singbox/rules/${entry.module}.json`)) continue;
    const mod = modules[entry.members[0]];
    if (mod.kind === 'remote') continue;
    const entries = entry.members.length === 1
      ? built.get(entry.module).entries
      : dedupe(entry.members.flatMap(name => built.get(name).entries));
    builtEntries += entries.length;

    writeFileSync(join(jsonDir, `${entry.module}.json`), JSON.stringify(toHeadless(entries), null, 2) + '\n');

    written.push(`singbox/rules/${entry.module}.json`);

    if (mod.dnsDomain) {
      writeFileSync(
        join(jsonDir, `${entry.module}-dns.json`),
        JSON.stringify(toDnsDomainRuleSet(entries), null, 2) + '\n',
      );
      written.push(`singbox/rules/${entry.module}-dns.json`);
    }
  }
  const moduleEntries = Object.fromEntries([...built].map(([name, set]) => [name, set.entries.length]));
  return { files: written, moduleEntries, builtEntries };
}
