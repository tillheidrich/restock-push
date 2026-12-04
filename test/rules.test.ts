import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePrice } from '../src/rules.js';
import type { ParsedObservation } from '../src/types.js';
import { SOURCE } from './helpers.js';

const limits = { maxPriceEur: 650, dealPriceEur: 500, budgetNewEur: 600, budgetRefurbEur: 450 };
const obs = (priceEur?: number, extra: Partial<ParsedObservation> = {}): ParsedObservation => ({ state: 'SHOP_AVAILABLE', priceEur, detail: '', ...extra });

test('deal, normal, over budget, above max', () => {
  assert.equal(evaluatePrice(obs(499.99), SOURCE, limits).level, 'deal');
  assert.equal(evaluatePrice(obs(549.99), SOURCE, limits).level, 'normal');
  assert.equal(evaluatePrice(obs(649.99), SOURCE, limits).level, 'over');
  assert.equal(evaluatePrice(obs(699.99), SOURCE, limits).level, 'none');
});

test('shipping is added to the total', () => {
  const r = evaluatePrice(obs(595, { shippingEur: 9.99 }), SOURCE, limits);
  assert.equal(r.totalEur, 604.99);
  assert.equal(r.level, 'over');
});

test('unknown shipping is noted, not hidden', () => {
  const r = evaluatePrice(obs(549.99), { ...SOURCE, shippingEur: undefined }, limits);
  assert.ok(r.notes.includes('shipping unknown'));
});

test('refurbished uses its own budget', () => {
  assert.equal(evaluatePrice(obs(499.99), { ...SOURCE, condition: 'refurbished' }, limits).level, 'over');
});

test('implausible prices are ignored', () => {
  assert.equal(evaluatePrice(obs(59.99), SOURCE, limits).level, 'none');
});

test('unknown price is only a quiet hint (could be above the ceiling)', () => {
  const r = evaluatePrice(obs(undefined), SOURCE, limits);
  assert.equal(r.level, 'over');
  assert.ok(r.notes.includes('price unknown'));
});

test('over budget can be silenced', () => {
  assert.equal(evaluatePrice(obs(649.99), SOURCE, { ...limits, notifyOverBudget: false }).level, 'none');
});
