import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FetchError } from '../src/http.js';
import { jitter, Monitor } from '../src/monitor.js';
import { productPage, queueFetcher, res, setup, SOURCE } from './helpers.js';

const quiet = { log: () => {} };

test('alerts once per availability, re-arms only after a confirmed sell-out', async () => {
  const { config, store, notifier, push } = setup();
  const f = queueFetcher({
    [SOURCE.url]: [
      res(productPage({ availability: 'OutOfStock' })),
      res(productPage()),
      res(productPage()),
      res(productPage({ availability: 'OutOfStock' })),
      res(productPage()),
    ],
  });
  const m = new Monitor(config, store, push, f, quiet);
  const source = config.sources[0]!;
  // The same source id never reuses a shared fetch, so every check fetches fresh data.
  for (let i = 0; i < 5; i++) await m.check(source);
  assert.equal(f.calls.length, 5);
  assert.equal(notifier.sent.length, 2);
  assert.match(notifier.sent[0]!.title, /Available: Example Shop/);
  assert.equal(notifier.sent[0]!.url, SOURCE.buyUrl);
  assert.equal(notifier.sent[0]!.tag, 'shop-exampleshop');
});

test('errors never re-arm an alert', async () => {
  const { config, store, notifier, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res(productPage()), new FetchError('timeout', 'timeout'), res(productPage())] });
  const m = new Monitor(config, store, push, f, quiet);
  const s = config.sources[0]!;
  await m.check(s);
  const r = await m.check(s);
  assert.equal(r.state, 'ERROR');
  assert.ok(r.nextDelaySec > s.intervalSec, 'backs off');
  await m.check(s);
  assert.equal(notifier.sent.length, 1);
});

test('price change while available alerts again', async () => {
  const { config, store, notifier, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res(productPage({ price: 549.99 })), res(productPage({ price: 499.99 }))] });
  const m = new Monitor(config, store, push, f, quiet);
  await m.check(config.sources[0]!);
  await m.check(config.sources[0]!);
  assert.equal(notifier.sent.length, 2);
  assert.equal(notifier.sent[1]!.level, 'deal');
});

test('bot protection stops the source, sends one ops push and never fetches again', async () => {
  const { config, store, notifier, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res('', 200, { 'cf-mitigated': 'challenge' })] });
  const m = new Monitor(config, store, push, f, quiet);
  const s = config.sources[0]!;
  const r1 = await m.check(s);
  assert.ok(r1.stopped);
  const r2 = await m.check(s);
  assert.ok(r2.stopped);
  assert.equal(f.calls.length, 1);
  assert.equal(notifier.sent.length, 1);
  assert.equal(notifier.sent[0]!.level, 'ops');
});

test('redirect to a foreign host blocks the source', async () => {
  const { config, store, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [new FetchError('target not allowed', 'redirect-blocked')] });
  const m = new Monitor(config, store, push, f, quiet);
  const r = await m.check(config.sources[0]!);
  assert.ok(r.stopped);
  assert.ok(store.getSource(SOURCE.id).blocked_reason);
});

test('shadow mode logs the alert but sends nothing', async () => {
  const { config, store, notifier, push } = setup({}, {}, true);
  const m = new Monitor(config, store, push, queueFetcher({ [SOURCE.url]: [res(productPage())] }), quiet);
  const r = await m.check(config.sources[0]!);
  assert.equal(r.alerted, true);
  assert.equal(notifier.sent.length, 0);
  assert.match(store.recentEvents(1)[0]!.push_result ?? '', /shadow/);
});

test('stop and purchase-confirmed halt all checks', async () => {
  const { config, store, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res(productPage())] });
  const m = new Monitor(config, store, push, f, quiet);
  store.setFlag('purchase_confirmed', 'x');
  assert.ok((await m.check(config.sources[0]!)).stopped);
  store.deleteFlag('purchase_confirmed');
  store.setFlag('stopped', 'true');
  assert.ok((await m.check(config.sources[0]!)).stopped);
  assert.equal(f.calls.length, 0);
});

test('two sources on the same page share one fetch', async () => {
  const { config, store, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res(productPage({ availability: 'OutOfStock' }))] });
  const m = new Monitor(config, store, push, f, quiet);
  await m.check(config.sources[0]!);
  await m.check({ ...config.sources[0]!, id: 'shop-console-bundle' });
  assert.equal(f.calls.length, 1);
});

test('parallel checks of the same available source alert only once', async () => {
  const { config, store, notifier, push } = setup();
  const f = queueFetcher({ [SOURCE.url]: [res(productPage())] });
  const m1 = new Monitor(config, store, push, f, quiet);
  const m2 = new Monitor(config, store, push, f, quiet);
  await Promise.all([m1.check(config.sources[0]!), m2.check(config.sources[0]!)]);
  assert.equal(notifier.sent.length, 1);
});

test('jitter stays within ±20 %', () => {
  assert.equal(jitter(100, () => 0), 80);
  assert.ok(Math.abs(jitter(100, () => 1) - 120) < 1e-9);
});
