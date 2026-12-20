import test from 'node:test';
import assert from 'node:assert/strict';
import { dedupeDomainEntries } from '../build/domain-dedupe.mjs';

const exact = (value) => ({ type: 'DOMAIN', value });
const suffix = (value) => ({ type: 'DOMAIN-SUFFIX', value });

test('同出口去重严格按域名标签边界，不把 badexample.com 当成 example.com 子域', () => {
  const earlier = [suffix('example.com'), exact('only-root.test'), { type: 'DOMAIN-KEYWORD', value: 'kw' }];
  const entries = [
    suffix('a.example.com'),
    exact('example.com'),
    suffix('badexample.com'),
    suffix('example.com.evil'),
    exact('sub.example.com'),
    exact('only-root.test'),
    suffix('only-root.test'),
    suffix('kw-covered.test'),
  ];
  const { entries: kept, removed } = dedupeDomainEntries(entries, earlier);
  assert.deepEqual(
    removed.map((e) => e.value),
    ['a.example.com', 'example.com', 'sub.example.com', 'only-root.test'],
  );
  assert.deepEqual(
    kept.map((e) => e.value),
    ['badexample.com', 'example.com.evil', 'only-root.test', 'kw-covered.test'],
  );
});

test('本模块更短后缀只覆盖真实子域，DOMAIN 后缀不被同值 DOMAIN 反向删除', () => {
  const entries = [
    suffix('example.com'),
    suffix('a.example.com'),
    exact('www.example.com'),
    suffix('badexample.com'),
    exact('badexample.com'),
    exact('example.com'),
  ];
  const { entries: kept, removed } = dedupeDomainEntries(entries);
  assert.deepEqual(
    removed.map((e) => `${e.type}:${e.value}`),
    [
      'DOMAIN-SUFFIX:a.example.com',
      'DOMAIN:www.example.com',
      'DOMAIN:badexample.com',
      'DOMAIN:example.com',
    ],
  );
  assert.deepEqual(
    kept.map((e) => `${e.type}:${e.value}`),
    ['DOMAIN-SUFFIX:example.com', 'DOMAIN-SUFFIX:badexample.com'],
  );
});

test('无法证明覆盖的关键字、正则与异常值保持原样', () => {
  const entries = [
    { type: 'DOMAIN-KEYWORD', value: 'foo' },
    { type: 'DOMAIN-REGEX', value: '^foo' },
    { type: 'DOMAIN-SUFFIX', value: '*.wild' },
  ];
  const { entries: kept, removed } = dedupeDomainEntries(entries, [suffix('foo')]);
  assert.deepEqual(removed, []);
  assert.deepEqual(kept, entries);
});
