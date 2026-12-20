import { isIP } from 'node:net';

const BITS_OF = { 4: 32, 6: 128 };

function parseIPv4(address) {
  const parts = address.split('.');
  if (parts.length !== 4) throw new Error(`非法 IPv4 地址: ${address}`);
  let value = 0n;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) throw new Error(`非法 IPv4 地址: ${address}`);
    const octet = Number(part);
    if (octet > 255) throw new Error(`非法 IPv4 地址: ${address}`);
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseIPv6(address) {
  if (!address.includes(':') || address.includes('.') || address.includes('%')) {
    throw new Error(`非法 IPv6 地址: ${address}`);
  }
  const halves = address.split('::');
  if (halves.length > 2) throw new Error(`非法 IPv6 地址: ${address}`);
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let groups;
  if (halves.length === 1) {
    if (left.length !== 8) throw new Error(`非法 IPv6 地址: ${address}`);
    groups = left;
  } else {
    const omitted = 8 - left.length - right.length;
    if (omitted < 1) throw new Error(`非法 IPv6 地址: ${address}`);
    groups = [...left, ...Array(omitted).fill('0'), ...right];
  }
  let value = 0n;
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(group)) throw new Error(`非法 IPv6 地址: ${address}`);
    value = (value << 16n) | BigInt(parseInt(group, 16));
  }
  return value;
}

function formatIPv4(value) {
  return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 0xffn)).join('.');
}

function formatIPv6(value) {
  const groups = Array.from({ length: 8 }, (_, index) =>
    Number((value >> BigInt(16 * (7 - index))) & 0xffffn),
  );
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < groups.length; ) {
    if (groups[start] !== 0) {
      start++;
      continue;
    }
    let end = start;
    while (end < groups.length && groups[end] === 0) end++;
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }
  if (bestLength < 2) return groups.map((g) => g.toString(16)).join(':');
  const before = groups.slice(0, bestStart).map((g) => g.toString(16)).join(':');
  const after = groups.slice(bestStart + bestLength).map((g) => g.toString(16)).join(':');
  if (before && after) return `${before}::${after}`;
  if (before) return `${before}::`;
  return `::${after}`;
}

function formatAddress(value, version) {
  return version === 4 ? formatIPv4(value) : formatIPv6(value);
}

/** 解析 IPv4/IPv6 CIDR，返回规范化后的区间（闭区间）。 */
export function parseCidr(text) {
  if (typeof text !== 'string') throw new Error('CIDR 必须是字符串');
  const slash = text.indexOf('/');
  if (slash === -1) throw new Error(`CIDR 缺少前缀长度: ${text}`);
  const address = text.slice(0, slash);
  const prefixText = text.slice(slash + 1);
  if (!/^\d+$/.test(prefixText)) throw new Error(`CIDR 前缀长度非法: ${text}`);

  const version = isIP(address);
  if (version !== 4 && version !== 6) throw new Error(`CIDR 地址非法: ${text}`);
  const bits = BITS_OF[version];
  const prefix = Number(prefixText);
  if (prefix < 0 || prefix > bits) throw new Error(`CIDR 前缀长度越界: ${text}`);

  const numeric = version === 4 ? parseIPv4(address) : parseIPv6(address);
  const hostBits = bits - prefix;
  const max = (1n << BigInt(bits)) - 1n;
  const blockSize = 1n << BigInt(hostBits);
  const start = numeric & (max - blockSize + 1n);
  return { version, bits, prefix, start, end: start | (blockSize - 1n) };
}

function rangeToCidrs(start, end, version) {
  const bits = BITS_OF[version];
  const out = [];
  let current = start;
  while (current <= end) {
    let prefix = bits;
    while (prefix > 0) {
      const largerBlock = 1n << BigInt(bits - (prefix - 1));
      if (current % largerBlock === 0n && current + largerBlock - 1n <= end) prefix--;
      else break;
    }
    const blockSize = 1n << BigInt(bits - prefix);
    out.push(`${formatAddress(current, version)}/${prefix}`);
    current += blockSize;
  }
  return out;
}

/** 从单个 CIDR 中减去若干 CIDR，保留不相交部分并拆成最小前缀块。 */
export function subtractCidr(cidr, exclusions) {
  const base = typeof cidr === 'string' ? parseCidr(cidr) : cidr;
  const masks = exclusions
    .map((item) => (typeof item === 'string' ? parseCidr(item) : item))
    .filter((item) => item.version === base.version);
  let ranges = [[base.start, base.end]];
  for (const mask of masks) {
    const next = [];
    for (const [start, end] of ranges) {
      if (mask.end < start || mask.start > end) {
        next.push([start, end]);
        continue;
      }
      if (mask.start > start) next.push([start, mask.start - 1n]);
      if (mask.end < end) next.push([mask.end + 1n, end]);
    }
    ranges = next;
  }
  return ranges.flatMap(([start, end]) => rangeToCidrs(start, end, base.version));
}

/** 从 payload 条目中扣除指定 CIDR；非 IP 条目原样保留。 */
export function excludeIpCidrEntries(entries, exclusions) {
  if (!exclusions || exclusions.length === 0) return entries;
  const masks = exclusions.map(parseCidr);
  const out = [];
  for (const entry of entries) {
    if (entry.type !== 'IP-CIDR' && entry.type !== 'IP-CIDR6') {
      out.push(entry);
      continue;
    }
    for (const value of subtractCidr(entry.value, masks)) {
      out.push({ ...entry, value });
    }
  }
  return out;
}
