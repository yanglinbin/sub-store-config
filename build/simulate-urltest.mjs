#!/usr/bin/env node
// 确定性 urltest 模拟：复刻 sing-box 1.14 的 Select() 语义（tolerance 只在“新节点更快”时切换），
// 用同一组节点/故障/抖动样本比较 interval/tolerance/idle_timeout 候选。
// 这是模拟，不是线上实测；报告里单独标注 source=simulation，样本数可复现。
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const getArg = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};
const OUT = getArg('--out', '');
const SEED = Number(getArg('--seed', '20261221'));
const SECONDS = Number(getArg('--seconds', '3600'));
const PROBES = Number(getArg('--probes', '5'));

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makeNode(name, base, random) {
  return {
    name,
    base,
    // 每个探测周期 ±jitter，模拟移动网络/机场入口抖动；可选故障窗口。
    sample(delay, jitter = 18) {
      return Math.max(1, Math.round(delay + (random() * 2 - 1) * jitter));
    },
  };
}

export function pick(history, tolerance, preferred = null) {
  let best = null;
  let bestDelay = 0;
  // 与 sing-box 1.14.3 Select() 一致：当前节点先作为基线；随后遍历所有节点，
  // 只有 delay + tolerance 严格小于当前基线时才替换。
  if (preferred && history.get(preferred) != null) {
    best = preferred;
    bestDelay = history.get(preferred);
  }
  for (const [name, delay] of history) {
    if (delay == null) continue;
    if (bestDelay === 0 || bestDelay > delay + tolerance) {
      best = name;
      bestDelay = delay;
    }
  }
  return best;
}

function select(history, tolerance, preferred) {
  return pick(history, tolerance, preferred);
}

export function simulateCandidate({ nodes, interval, tolerance, idleTimeout = 900, seconds = 3600, probes = 5, seed = 1 }) {
  const random = rng(seed);
  const history = new Map();
  let selected = null;
  let switches = 0;
  let downtime = 0;
  let probesRun = 0;
  let lastProbe = -Infinity;
  let lastActive = 0;
  const failures = new Set();
  const latency = new Map(nodes.map((node) => [node.name, node.base]));

  // 故障注入：每个候选跑同一时间线（t=300 起日本节点变快；t=600 起日本节点失败 120s；
  // t=1800 起香港节点抖动 180s）
  for (let t = 0; t <= seconds; t += 1) {
    if (t === 300) latency.set('🇯🇵Japan 02', 80);
    if (t === 600) failures.add('🇯🇵Japan 02');
    if (t === 720) {
      failures.delete('🇯🇵Japan 02');
      latency.set('🇯🇵Japan 02', 145);
    }
    if (t === 1800) failures.add('🇭🇰Hong Kong 02');
    if (t === 1980) failures.delete('🇭🇰Hong Kong 02');
    if (t === 2400) latency.set('🇭🇰Hong Kong 01', 300);

    // 模拟“每分钟至少有一条新连接”：ticker 持续运行，idle_timeout 只用于统计
    // 探测停摆窗口，不改变候选之间的比较结果。
    if (t - lastProbe < interval) continue;
    lastProbe = t;
    probesRun += 1;
    for (let i = 0; i < probes; i++) {
      for (const node of nodes) {
        if (failures.has(node.name)) {
          history.set(node.name, null);
        } else {
          history.set(node.name, node.sample(latency.get(node.name)));
        }
      }
      const next = select(history, tolerance, selected);
      if (next && next !== selected) {
        if (selected !== null) switches += 1;
        selected = next;
      }
      if (selected === null) downtime += 1;
    }
  }
  const idleStopped = seconds - lastActive > idleTimeout;
  return {
    interval,
    tolerance,
    idleTimeout,
    switches,
    downtime,
    probesRun,
    probesPerHour: Math.round((probesRun / seconds) * 3600),
    selected,
    idleStopped,
  };
}

const nodes = [
  makeNode('🇭🇰Hong Kong 01', 105, rng(SEED + 1)),
  makeNode('🇭🇰Hong Kong 02', 120, rng(SEED + 2)),
  makeNode('🇯🇵Japan 01', 130, rng(SEED + 3)),
  makeNode('🇯🇵Japan 02', 145, rng(SEED + 4)),
  makeNode('🇺🇸United States 01', 220, rng(SEED + 5)),
];

const candidates = [
  { interval: 300, tolerance: 500, idleTimeout: 900 },
  { interval: 180, tolerance: 50, idleTimeout: 900 },
  { interval: 180, tolerance: 80, idleTimeout: 900 },
  { interval: 180, tolerance: 120, idleTimeout: 900 },
  { interval: 180, tolerance: 80, idleTimeout: 1800 },
];

const results = candidates.map((c) =>
  simulateCandidate({ nodes, seconds: SECONDS, probes: PROBES, seed: SEED, ...c }),
);
const report = {
  source: 'simulation',
  generatedAt: new Date().toISOString(),
  seed: SEED,
  seconds: SECONDS,
  probesPerInterval: PROBES,
  nodes: nodes.map((n) => ({ name: n.name, base: n.base })),
  results,
  notes: [
    '这不是线上流量统计；只用于在相同节点/故障/抖动样本下比较候选参数。',
    'tolerance 语义按 sing-box 1.14.3 protocol/group/urltest.go 的 Select()：只有新节点比当前节点快 > tolerance 才切换。',
    'switches 是模拟期间的选择器变化次数；downtime 是探测间隔内没有可用节点的秒数（近似）。',
  ],
};
const text = JSON.stringify(report, null, 2) + '\n';
if (OUT) writeFileSync(OUT, text);
process.stdout.write(text);
