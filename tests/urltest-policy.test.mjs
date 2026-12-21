import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { pick } from '../build/simulate-urltest.mjs';

test('urltest 选值来自配置，且不会误用 mihomo 的 lazy 字段', () => {
  const cfg = parse(readFileSync('config/urltest.yaml', 'utf8'));
  assert.equal(cfg.interval, 180);
  assert.equal(cfg.tolerance, 80);
  assert.equal(cfg.idle_timeout, 900);
  assert.equal(cfg.interrupt_exist_connections, false);
  assert.equal('lazy' in cfg, false);
});

test('urltest tolerance 语义：只有新节点快出阈值才切换', () => {
  const history = new Map([
    ['hk-1', 120],
    ['hk-2', 90],
  ]);
  assert.equal(pick(history, 50, 'hk-1'), 'hk-1', '快 30ms 不应切换');
  assert.equal(pick(history, 29, 'hk-1'), 'hk-2', '快 30ms 且阈值 29ms 才切换');
  assert.equal(pick(new Map([['hk-1', null], ['hk-2', 90]]), 80, 'hk-1'), 'hk-2', '当前节点失败时立即选可用节点');
  assert.equal(pick(new Map(), 80, null), null, '没有可用节点时返回 null');
});
