import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCidr, subtractCidr, excludeIpCidrEntries } from '../build/cidr.mjs';

test('CIDR 差集精确扣除 FakeIP，并保留普通 IPv4/IPv6 局域网', () => {
  assert.deepEqual(
    subtractCidr('198.18.0.0/15', ['198.18.0.0/15']),
    [],
  );
  assert.deepEqual(
    subtractCidr('fc00::/7', ['fc00::/18']),
    [
      'fc00:4000::/18',
      'fc00:8000::/17',
      'fc01::/16',
      'fc02::/15',
      'fc04::/14',
      'fc08::/13',
      'fc10::/12',
      'fc20::/11',
      'fc40::/10',
      'fc80::/9',
      'fd00::/8',
    ],
  );
});

test('CIDR 差集不误删不相交网段，并支持 IPv4/IPv6 混合排除表', () => {
  assert.deepEqual(
    subtractCidr('192.168.0.0/16', ['198.18.0.0/15', 'fc00::/18']),
    ['192.168.0.0/16'],
  );
  assert.deepEqual(
    subtractCidr('fc00::/18', ['198.18.0.0/15']),
    ['fc00::/18'],
  );
});

test('excludeIpCidrEntries 保留条目顺序与类型', () => {
  const entries = [
    { type: 'IP-CIDR', value: '192.168.0.0/16' },
    { type: 'IP-CIDR', value: '198.18.0.0/15' },
    { type: 'IP-CIDR6', value: 'fc00::/7' },
  ];
  assert.deepEqual(excludeIpCidrEntries(entries, ['198.18.0.0/15', 'fc00::/18']), [
    { type: 'IP-CIDR', value: '192.168.0.0/16' },
    { type: 'IP-CIDR6', value: 'fc00:4000::/18' },
    { type: 'IP-CIDR6', value: 'fc00:8000::/17' },
    { type: 'IP-CIDR6', value: 'fc01::/16' },
    { type: 'IP-CIDR6', value: 'fc02::/15' },
    { type: 'IP-CIDR6', value: 'fc04::/14' },
    { type: 'IP-CIDR6', value: 'fc08::/13' },
    { type: 'IP-CIDR6', value: 'fc10::/12' },
    { type: 'IP-CIDR6', value: 'fc20::/11' },
    { type: 'IP-CIDR6', value: 'fc40::/10' },
    { type: 'IP-CIDR6', value: 'fc80::/9' },
    { type: 'IP-CIDR6', value: 'fd00::/8' },
  ]);
});

test('非法 CIDR 明确报错', () => {
  assert.throws(() => parseCidr('198.18.0.0/33'), /越界/);
  assert.throws(() => parseCidr('not-a-cidr/24'), /地址非法/);
});
