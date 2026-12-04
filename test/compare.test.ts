import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareAlerts, relayMerchant } from '../src/compare.js';

test('pairs own and relay alerts per merchant', () => {
  const t = 1_800_000_000_000;
  const r = compareAlerts([
    { merchant: 'Shop', atMs: t, origin: 'own' },
    { merchant: 'Shop', atMs: t + 5000, origin: 'relay' },
    { merchant: 'Shop', atMs: t + 3_600_000, origin: 'own' },
    { merchant: 'Shop', atMs: t + 3_600_000, origin: 'relay' },
    { merchant: 'Shop', atMs: t + 7_200_000, origin: 'relay' },
  ])[0]!;
  assert.equal(r.pairs, 2);
  assert.equal(r.won, 1);
  assert.equal(r.tie, 1);
  assert.equal(r.relayOnly, 1);
});

test('relayMerchant reads the merchant from the event text', () => {
  assert.equal(relayMerchant('#622 Example Shop | 549,99 € Console'), 'Example Shop');
  assert.equal(relayMerchant('other'), undefined);
});
