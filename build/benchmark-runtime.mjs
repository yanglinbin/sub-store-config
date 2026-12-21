#!/usr/bin/env node
// 只读运行时基线：查询 sing-box clash_api 的 /proxies 与 /dns/query，不重启、不改配置。
// 用法：
//   node build/benchmark-runtime.mjs --api http://127.0.0.1:9090
//   node build/benchmark-runtime.mjs --api http://127.0.0.1:9090 --json > baseline.json
// 注意：DNS 查询经过 sing-box 的 DNS 规则，会受缓存与当前网络影响；报告里同时记录样本数和
// “冷/热”定义，不把一次 spot check 当成全网统计。
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const API = (getArg('--api', process.env.SINGBOX_API || 'http://127.0.0.1:9090')).replace(/\/$/, '');
const OUT = getArg('--out', '');
const ROUNDS = Number(getArg('--rounds', process.env.BENCH_ROUNDS || '7'));
const GROUPS = (getArg('--groups', '香港,台湾,日本,美国,新加坡') || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const DNS_CASES = [
  ['www.google.com', 'A'],
  ['www.google.com', 'AAAA'],
  ['mmbiz.qpic.cn', 'A'],
  ['mmbiz.qpic.cn', 'AAAA'],
  ['api.openai.com', 'A'],
  ['claude.ai', 'A'],
  ['gemini.google.com', 'A'],
  ['github.com', 'A'],
];

async function getJson(path, timeout = 6000) {
  const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json();
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function summarize(values) {
  return {
    n: values.length,
    min: values.length ? Math.min(...values) : null,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: values.length ? Math.max(...values) : null,
  };
}

function dnsAnswer(json) {
  return (json.Answer || [])
    .filter((a) => a.type === 1 || a.type === 28)
    .map((a) => a.data);
}

async function dnsQuery(name, type) {
  const start = performance.now();
  try {
    const json = await getJson(
      `/dns/query?name=${encodeURIComponent(name)}&type=${encodeURIComponent(type)}`,
      8000,
    );
    return {
      ms: Math.round((performance.now() - start) * 10) / 10,
      status: json.Status,
      answers: dnsAnswer(json),
    };
  } catch (error) {
    return {
      ms: Math.round((performance.now() - start) * 10) / 10,
      error: error.name === 'TimeoutError' ? 'timeout' : error.message,
      answers: [],
    };
  }
}

function groupsOf(proxies) {
  const out = {};
  for (const [name, proxy] of Object.entries(proxies)) {
    if (proxy.type !== 'Selector' && proxy.type !== 'URLTest') continue;
    out[name] = {
      type: proxy.type,
      now: proxy.now ?? null,
      all: proxy.all ?? [],
      history: proxy.history ?? [],
    };
  }
  return out;
}

function nodeLatencies(proxies) {
  const out = {};
  for (const [name, proxy] of Object.entries(proxies)) {
    if (proxy.type === 'Selector' || proxy.type === 'URLTest') continue;
    const history = proxy.history ?? [];
    out[name] = {
      type: proxy.type,
      last: history.length ? history.at(-1).delay : null,
      samples: history.length,
    };
  }
  return out;
}

async function main() {
  const version = await getJson('/version', 3000).catch(() => null);
  const before = await getJson('/proxies', 6000);
  const groups = groupsOf(before.proxies);
  const nodes = nodeLatencies(before.proxies);

  // 触发地区组 urltest：只启动探测，不修改选择器；结果写进 /proxies 的 history。
  const triggered = [];
  for (const group of GROUPS) {
    if (!groups[group]) continue;
    const start = performance.now();
    try {
      const res = await fetch(
        `${API}/group/${encodeURIComponent(group)}/delay?timeout=5000&url=${encodeURIComponent('https://www.gstatic.com/generate_204')}`,
        { signal: AbortSignal.timeout(8000) },
      );
      const body = await res.text();
      triggered.push({
        group,
        status: res.status,
        ms: Math.round((performance.now() - start) * 10) / 10,
        result: body.slice(0, 400),
      });
    } catch (error) {
      triggered.push({ group, error: error.message });
    }
  }

  await sleep(1200);
  const after = await getJson('/proxies', 6000).catch(() => before);
  const afterGroups = groupsOf(after.proxies);
  const afterNodes = nodeLatencies(after.proxies);

  // DNS 冷/热：同一查询先连续测 1 次冷（不清 sing-box 缓存，仅记录“本次首个样本”），
  // 再测 ROUNDS 次热样本。这样不会为了基准而重启服务或清空生产缓存。
  const dns = [];
  for (const [name, type] of DNS_CASES) {
    const cold = await dnsQuery(name, type);
    const warm = [];
    for (let i = 0; i < ROUNDS; i++) {
      warm.push(await dnsQuery(name, type));
      await sleep(60);
    }
    dns.push({
      name,
      type,
      cold,
      warm: {
        ...summarize(warm.map((x) => x.ms)),
        errors: warm.filter((x) => x.error).length,
        answers: warm.at(-1)?.answers ?? [],
      },
    });
  }

  const report = {
    generatedAt: new Date().toISOString(),
    api: API,
    version: version?.version ?? null,
    groups: afterGroups,
    groupBefore: groups,
    nodes: afterNodes,
    nodesBefore: nodes,
    triggered,
    dns,
    notes: [
      'cold = 本进程对每个 (name,type) 的第一次查询；未清空 sing-box 缓存，因此可能已是热缓存。',
      `warm = 同一查询连续 ${ROUNDS} 次，样本数见每个条目的 warm.n。`,
      'group delay 结果只代表当前时刻；地区组节点数来自 /proxies 的 all 字段。',
      '本脚本只读，不修改选择器、不重启 sing-box、不改变生产配置。',
    ],
  };
  const text = JSON.stringify(report, null, 2) + '\n';
  if (OUT) writeFileSync(OUT, text);
  process.stdout.write(text);
}

main().catch((error) => {
  console.error(`benchmark-runtime: ${error.stack || error.message}`);
  process.exit(1);
});
