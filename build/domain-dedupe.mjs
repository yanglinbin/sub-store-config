const DOMAIN_RE = /^[a-z0-9_-]+(?:\.[a-z0-9_-]+)*$/i;
const DOMAIN = 'DOMAIN';
const DOMAIN_SUFFIX = 'DOMAIN-SUFFIX';

function normalizeDomain(value) {
  const normalized = String(value).trim().toLowerCase().replace(/\.$/, '');
  return DOMAIN_RE.test(normalized) ? normalized : null;
}

function addDomainSets(entries, exact, suffix) {
  for (const entry of entries) {
    const normalized = normalizeDomain(entry.value);
    if (!normalized) continue;
    if (entry.type === DOMAIN) exact.add(normalized);
    else if (entry.type === DOMAIN_SUFFIX) suffix.add(normalized);
  }
}

function coveredBySuffix(value, suffixes, { strict = false } = {}) {
  let current = value;
  let first = true;
  while (true) {
    if ((!strict || !first) && suffixes.has(current)) return true;
    const dot = current.indexOf('.');
    if (dot === -1) return false;
    current = current.slice(dot + 1);
    first = false;
  }
}

/**
 * 删除被更早同出口规则或本模块更短后缀完全覆盖的 domain 条目。
 * 只处理 DOMAIN / DOMAIN-SUFFIX；keyword/regex 与无法严格证明覆盖的条目全部保留。
 */
export function dedupeDomainEntries(entries, earlierEntries = []) {
  const earlierExact = new Set();
  const earlierSuffix = new Set();
  addDomainSets(earlierEntries, earlierExact, earlierSuffix);

  const ownSuffix = new Set();
  for (const entry of entries) {
    if (entry.type !== DOMAIN_SUFFIX) continue;
    const normalized = normalizeDomain(entry.value);
    if (normalized) ownSuffix.add(normalized);
  }

  const kept = [];
  const removed = [];
  for (const entry of entries) {
    const normalized = normalizeDomain(entry.value);
    if (!normalized || (entry.type !== DOMAIN && entry.type !== DOMAIN_SUFFIX)) {
      kept.push(entry);
      continue;
    }

    let covered;
    if (entry.type === DOMAIN) {
      covered =
        earlierExact.has(normalized) ||
        coveredBySuffix(normalized, earlierSuffix) ||
        coveredBySuffix(normalized, ownSuffix);
    } else {
      covered =
        coveredBySuffix(normalized, earlierSuffix) ||
        coveredBySuffix(normalized, ownSuffix, { strict: true });
    }

    if (covered) removed.push(entry);
    else kept.push(entry);
  }
  return { entries: kept, removed };
}
