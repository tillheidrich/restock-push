import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkProduct, detectBlock, MAX_DELAY_SEC, parseDecimal, parseRetryAfter } from '../src/adapters/common.js';
import { jsonLdAdapter } from '../src/adapters/jsonld.js';
import { compareAlerts, relayMerchant } from '../src/compare.js';
import { loadConfig, type RelayRules } from '../src/config.js';
import { Store } from '../src/db.js';
import type { Fetcher } from '../src/http.js';
import { jitter, Monitor } from '../src/monitor.js';
import { NtfyNotifier } from '../src/push.js';
import { parseEuro, parsePostText, Relay } from '../src/relay.js';
import { makeConfig, productPage, queueFetcher, RELAY_RULES, res, setup, SOURCE } from './helpers.js';

const quiet = { log: () => {} };
const rules = { ...RELAY_RULES } as RelayRules;

// Review #1 (P0): huge Retry-After must never become a 1 ms timer loop.
test('Retry-After is parsed and clamped', () => {
  assert.equal(parseRetryAfter('99999999'), MAX_DELAY_SEC);
  assert.equal(parseRetryAfter('-5'), undefined);
  assert.equal(parseRetryAfter('abc'), undefined);
  assert.equal(parseRetryAfter('120'), 120);
  const now = Date.parse('2026-12-04T10:00:00Z');
  assert.equal(parseRetryAfter('Fri, 04 Dec 2026 10:01:00 GMT', now), 60);
});

test('every scheduled delay stays below the timer overflow limit', async () => {
  assert.ok(jitter(1e12) * 1000 < 2 ** 31 - 1);
  assert.ok(jitter(Number.NaN) * 1000 < 2 ** 31 - 1);
  const { config, store, push } = setup();
  const m = new Monitor(config, store, push, queueFetcher({ [SOURCE.url]: [res('', 503, { 'retry-after': '99999999' })] }), quiet);
  const r = await m.check(config.sources[0]!);
  assert.ok(r.nextDelaySec <= MAX_DELAY_SEC);
  const ctx = setup();
  const relay = new Relay(ctx.config, ctx.store, ctx.push, queueFetcher({ 'https://t.me/s/restockchannel': [res('', 502, { 'retry-after': '99999999' })] }), quiet);
  assert.ok((await relay.poll()).nextDelaySec <= MAX_DELAY_SEC);
});

// Review #2: a post that merely mentions "captcha" must not stop the relay.
test('challenge words inside real content do not block', () => {
  const page = '<div class="tgme_widget_message_wrap"><div data-post="c/1">Amazon: captcha at checkout, access denied</div></div>';
  assert.equal(detectBlock(res(page), /tgme_widget_message/), undefined);
  assert.ok(detectBlock(res('<title>Just a moment...</title>'), /tgme_widget_message/));
  assert.equal(jsonLdAdapter(res(productPage({ name: 'Console with captcha mention' })), SOURCE, new Date()).blocked, undefined);
});

// Review #3: emoji-only first line must not skip the product filter.
test('emoji-only first line: title is the first line with letters', () => {
  const p = parsePostText('🔥🔥🔥\nWireless Headset PRO\n549,99 €\nShop: exampleshop\nBack in stock', rules);
  assert.equal(p.title, 'Wireless Headset PRO');
  assert.ok(checkProduct(p.title, rules));
  assert.ok(checkProduct('', { include: ['console'] }), 'empty title fails when include is set');
});

// Review #4: integer prices and German formats in JSON-LD.
test('prices without decimals and localized JSON-LD strings', () => {
  assert.equal(parseEuro('1499 €'), 1499);
  assert.equal(parseEuro('549,- €'), 549);
  assert.equal(parseEuro('Preis: 899 EUR'), 899);
  assert.equal(parseEuro('Order #12345'), undefined);
  assert.equal(parseDecimal('1.234,56'), 1234.56);
  assert.equal(parseDecimal('1,234.56'), 1234.56);
  assert.equal(parseDecimal('549.99'), 549.99);
  assert.equal(parseDecimal('549.9'), 549.9);
  assert.equal(parseDecimal('4.9'), 4.9);
  assert.equal(parseDecimal('1.234'), 1234);
  assert.equal(parseDecimal('1.234.567'), 1234567);
  assert.equal(parseDecimal('899'), 899);
  assert.equal(parseEuro('5 European shops'), undefined);
  assert.equal(parseEuro('549,9 €'), 549.9);
  assert.equal(jsonLdAdapter(res(productPage({ price: '1.234,56' })), SOURCE, new Date()).priceEur, 1234.56);
});

test('a relay post above the ceiling does not alert', async () => {
  const ctx = setup();
  const post = (id: number, text: string) =>
    `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="restockchannel/${id}"><div class="tgme_widget_message_text">${text.replace(/\n/g, '<br/>')}</div><time datetime="2026-12-01T08:06:05+00:00"></time></div></div>`;
  const f = queueFetcher({
    'https://t.me/s/restockchannel': [res(post(10, 'x'))],
    'https://t.me/s/restockchannel?after=10': [res(post(11, 'Game Console Digital\n1499 €\nShop: exampleshop\nBack in stock'))],
  });
  const relay = new Relay(ctx.config, ctx.store, ctx.push, f, quiet);
  await relay.poll();
  assert.equal((await relay.poll()).alerts, 0);
});

// Review #5: default patterns must not read "unavailable" as a restock.
test('default restock patterns respect negations', () => {
  const c = loadConfig({ SOURCES_FILE: makeConfigFile(), DATA_DIR: '/tmp' });
  const d = c.relay.rules;
  assert.equal(parsePostText('Console\n549,99 €\nunavailable', d).restock, false);
  assert.equal(parsePostText('Console\n549,99 €\nnicht mehr verfügbar', d).restock, false);
  assert.equal(parsePostText('Console\n549,99 €\nnot in stock', d).restock, false);
  assert.equal(parsePostText('Console\n549,99 €\nBack in stock!', d).restock, true);
  assert.equal(parsePostText('Console\n549,99 €\nWieder verfügbar', d).restock, true);
});

function makeConfigFile(): string {
  // a config file without relay rules, so the defaults apply
  const c = makeConfig({}, { relay: undefined });
  return c.dataDir + '/sources.json';
}

// Review #6 + #12: relay blocks send an ops push, also on a foreign redirect and on the shortlink host.
test('relay block sends an ops push', async () => {
  const ctx = setup();
  const relay = new Relay(ctx.config, ctx.store, ctx.push, queueFetcher({ 'https://t.me/s/restockchannel': [res('', 403)] }), quiet);
  assert.ok((await relay.poll()).stopped);
  assert.equal(ctx.notifier.sent.length, 1);
  assert.equal(ctx.notifier.sent[0]!.level, 'ops');
});

test('blocked shortlink host turns resolution off and notifies once', async () => {
  const ctx = setup();
  const post = (id: number) =>
    `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="restockchannel/${id}"><div class="tgme_widget_message_text">Game Console Digital ${id}<br/>549,99 €<br/>Shop: exampleshop<br/>Back in stock</div><a href="https://short.example/abc${id}">x</a><time datetime="2026-12-01T08:06:05+00:00"></time></div></div>`;
  const f = queueFetcher({
    'https://t.me/s/restockchannel': [res(post(10))],
    'https://t.me/s/restockchannel?after=10': [res(post(11) + post(12))],
    'https://short.example/abc11': [res('', 429)],
    'https://short.example/abc12': [res('', 302, { location: 'https://tracker.example/p/exampleshop/de/1234567' })],
  });
  const relay = new Relay(ctx.config, ctx.store, ctx.push, f, quiet);
  await relay.poll();
  await relay.poll();
  assert.equal(f.calls.filter((c) => c.url.startsWith('https://short.example')).length, 1);
  assert.equal(ctx.notifier.sent.filter((m) => m.level === 'ops').length, 1);
  assert.ok(ctx.notifier.sent.filter((m) => m.level !== 'ops').every((m) => m.url?.startsWith('https://t.me/')));
});

test('a dead shortlink (404) does not switch off resolution', async () => {
  const ctx = setup();
  const post = (id: number) =>
    `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="restockchannel/${id}"><div class="tgme_widget_message_text">Game Console Digital ${id}<br/>549,99 €<br/>Shop: exampleshop<br/>Back in stock</div><a href="https://short.example/abc${id}">x</a><time datetime="2026-12-01T08:06:05+00:00"></time></div></div>`;
  const f = queueFetcher({
    'https://t.me/s/restockchannel': [res(post(10))],
    'https://t.me/s/restockchannel?after=10': [res(post(11) + post(12))],
    'https://short.example/abc11': [res('', 404)],
    'https://short.example/abc12': [res('', 302, { location: 'https://tracker.example/p/exampleshop/de/1234567' })],
  });
  const relay = new Relay(ctx.config, ctx.store, ctx.push, f, quiet);
  await relay.poll();
  await relay.poll();
  assert.equal(ctx.notifier.sent.filter((m) => m.level === 'ops').length, 0);
  assert.ok(ctx.notifier.sent.some((m) => m.url === 'https://shop.example/product/-1234567.html'));
});

// Review #8: no free-form User-Agent.
test('User-Agent stays honest; only a contact can be appended', () => {
  const c = makeConfig({ USER_AGENT: 'Mozilla/5.0 (Windows NT 10.0) Chrome/130', USER_AGENT_CONTACT: 'https://example.org/contact' });
  assert.match(c.userAgent, /restock-push/);
  assert.match(c.userAgent, /example\.org\/contact/);
  assert.doesNotMatch(c.userAgent, /Windows/);
});

// Review #11: Stop pressed while a fetch is running → no alert.
test('halt during a running fetch suppresses the alert', async () => {
  const { config, store, notifier, push } = setup();
  const slow = (async () => {
    store.setFlag('purchase_confirmed', 'x');
    return res(productPage());
  }) as unknown as Fetcher;
  const m = new Monitor(config, store, push, slow, quiet);
  const r = await m.check(config.sources[0]!);
  assert.ok(r.stopped);
  assert.equal(notifier.sent.length, 0);
});

// Review #13: live path must not advance last_id.
test('live ingest does not advance the polling position', async () => {
  const ctx = setup();
  const relay = new Relay(ctx.config, ctx.store, ctx.push, queueFetcher({}), quiet);
  ctx.store.setFlag('relay-restockchannel:last_id', '10');
  await relay.ingest([{ id: 15, postedAt: '', title: 'Game Console Digital', priceEur: 549.99, shop: 'exampleshop', restock: true }]);
  assert.equal(ctx.store.getFlag('relay-restockchannel:last_id'), '10');
});

// Review #15: merchants with spaces pair in the comparison.
test('comparison pairs merchants with spaces', () => {
  const t = 1_800_000_000_000;
  const m = relayMerchant('#11 Example Shop | 549,99 € x')!;
  const r = compareAlerts([
    { merchant: 'Example Shop', atMs: t, origin: 'own' },
    { merchant: m, atMs: t + 2000, origin: 'relay' },
  ]);
  assert.equal(r[0]!.pairs, 1);
});

// Review #19: ntfy under a sub-path.
test('ntfy posts to the base path of the topic URL', async () => {
  const posted: string[] = [];
  const n = new NtfyNotifier('https://host.example/ntfy/restock', undefined, async (url) => {
    posted.push(url);
    return 200;
  });
  await n.send({ title: 't', message: 'm', level: 'normal', tag: 'x' });
  assert.deepEqual(posted, ['https://host.example/ntfy']);
});

// prune() keeps recent data and removes old rows.
test('prune removes old observations, events and dedupe flags', () => {
  const store = new Store(':memory:');
  const old = '2020-01-01T00:00:00.000Z';
  store.addObservation({ sourceId: 's', state: 'UNKNOWN', detail: '', timing: { requestStart: old, responseReceived: '', parsed: '', fetchMs: 1, parseMs: 0 } });
  store.addObservation({ sourceId: 's', state: 'UNKNOWN', detail: '', timing: { requestStart: new Date().toISOString(), responseReceived: '', parsed: '', fetchMs: 1, parseMs: 0 } });
  store.setFlag('relay-x:dup:a', '0');
  store.setFlag('relay-x:dup:b', String(Date.now()));
  store.prune();
  assert.equal(store.fetchLatencies('s').length, 1);
  assert.equal(store.getFlag('relay-x:dup:a'), undefined);
  assert.ok(store.getFlag('relay-x:dup:b'));
});
