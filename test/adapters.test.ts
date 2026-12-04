import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProduct, decodeEntities, detectBlock } from '../src/adapters/common.js';
import { articleNumber, jsonLdAdapter } from '../src/adapters/jsonld.js';
import { evaluatePrice } from '../src/rules.js';
import { productPage, res, SOURCE } from './helpers.js';

const now = new Date();

test('jsonld: in stock with price and seller', () => {
  const o = jsonLdAdapter(res(productPage()), SOURCE, now);
  assert.equal(o.state, 'SHOP_AVAILABLE');
  assert.equal(o.priceEur, 549.99);
  assert.equal(o.thirdPartySeller, false);
  assert.equal(o.productMismatch, undefined);
});

test('jsonld: sold out', () => {
  assert.equal(jsonLdAdapter(res(productPage({ availability: 'OutOfStock' })), SOURCE, now).state, 'UNAVAILABLE');
});

test('jsonld: pre-order is only a signal', () => {
  assert.equal(jsonLdAdapter(res(productPage({ availability: 'PreOrder' })), SOURCE, now).state, 'AVAILABLE_SIGNAL');
});

test('jsonld: picks the wanted article, not the first product', () => {
  const other = productPage({ sku: '7654321', name: 'Game Console Pro' });
  const wanted = productPage({ sku: '1234567', availability: 'OutOfStock' });
  const o = jsonLdAdapter(res(other + wanted), SOURCE, now);
  assert.equal(o.state, 'UNAVAILABLE');
});

test('jsonld: wanted article missing is an error, not a false alert', () => {
  const o = jsonLdAdapter(res(productPage({ sku: '999999' })), SOURCE, now);
  assert.equal(o.state, 'ERROR');
});

test('jsonld: wrong variant is flagged and never alerts', () => {
  const o = jsonLdAdapter(res(productPage({ name: 'Game Console Pro' })), SOURCE, now);
  assert.match(o.productMismatch ?? '', /excluded/);
  assert.equal(evaluatePrice(o, SOURCE, { maxPriceEur: 650, dealPriceEur: 500 }).level, 'none');
});

test('jsonld: third-party seller is flagged', () => {
  assert.equal(jsonLdAdapter(res(productPage({ seller: 'Some Marketplace Trader' })), SOURCE, now).thirdPartySeller, true);
});

test('jsonld: broken JSON-LD is ignored', () => {
  const o = jsonLdAdapter(res('<script type="application/ld+json">{nope</script>'), SOURCE, now);
  assert.equal(o.state, 'ERROR');
});

test('detectBlock: challenges, rate limits and denied access stop the source', () => {
  assert.ok(detectBlock(res('', 200, { 'cf-mitigated': 'challenge' })));
  assert.ok(detectBlock(res('', 429)));
  assert.ok(detectBlock(res('', 403)));
  assert.ok(detectBlock(res('<title>Just a moment...</title>', 503)));
  assert.equal(detectBlock(res(productPage())), undefined);
});

test('jsonld: block is reported as blocked', () => {
  const o = jsonLdAdapter(res('', 200, { 'cf-mitigated': 'challenge' }), SOURCE, now);
  assert.ok(o.blocked);
});

test('checkProduct: include must match, exclude must not', () => {
  assert.equal(checkProduct('Game Console Digital', SOURCE), undefined);
  assert.ok(checkProduct('Wireless Headset', SOURCE));
  assert.ok(checkProduct('Console controller', SOURCE));
  assert.equal(checkProduct('Console + controller bundle', SOURCE), undefined);
});

test('decodeEntities: no double decoding', () => {
  assert.equal(decodeEntities('&amp;lt;b&amp;gt;'), '&lt;b&gt;');
  assert.equal(decodeEntities('Tom &amp; Jerry &#39;x&#39;'), "Tom & Jerry 'x'");
});

test('articleNumber', () => {
  assert.equal(articleNumber('https://shop.example/p/thing-1234567.html'), '1234567');
  assert.equal(articleNumber('https://shop.example/p/thing'), undefined);
});
