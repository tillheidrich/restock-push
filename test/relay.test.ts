import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directShopUrl, parseChannelPage, parseEuro, parsePostText, Relay } from '../src/relay.js';
import { postFromMessage } from '../src/telegram-live.js';
import { queueFetcher, res, RELAY_RULES, setup } from './helpers.js';
import type { RelayRules } from '../src/config.js';

const rules = { ...RELAY_RULES } as RelayRules;
const quiet = { log: () => {} };

function post(id: number, text: string, link?: string): string {
  const html = text.replace(/\n/g, '<br/>');
  return `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="restockchannel/${id}">
<div class="tgme_widget_message_text js-message_text" dir="auto">${html}</div>
${link ? `<a href="${link}">Buy</a>` : ''}<time datetime="2026-12-01T08:06:05+00:00"></time></div></div>`;
}

const RESTOCK = '🟢 Game Console Digital Edition\n💶 549,99 €\nShop: exampleshop\nBack in stock!';

test('parseEuro handles German and English formats', () => {
  assert.equal(parseEuro('549,99 €'), 549.99);
  assert.equal(parseEuro('€549.99'), 549.99);
  assert.equal(parseEuro('1.234,56 €'), 1234.56);
  assert.equal(parseEuro('1,234.56 €'), 1234.56);
  assert.equal(parseEuro('no price'), undefined);
});

test('parsePostText reads title, price, shop and status', () => {
  const p = parsePostText(RESTOCK, rules);
  assert.equal(p.title, 'Game Console Digital Edition');
  assert.equal(p.priceEur, 549.99);
  assert.equal(p.shop, 'exampleshop');
  assert.equal(p.restock, true);
  assert.equal(parsePostText('Console\n549,99 €\nSold out', rules).restock, false);
});

test('parseChannelPage extracts posts and only matching shortlinks', () => {
  const html = post(10, RESTOCK, 'https://short.example/abc123') + post(11, RESTOCK, 'https://evil.example/x');
  const posts = parseChannelPage(html, 'restockchannel', rules);
  assert.deepEqual(posts.map((p) => p.id), [10, 11]);
  assert.equal(posts[0]!.shortLink, 'https://short.example/abc123');
  assert.equal(posts[1]!.shortLink, undefined);
});

test('directShopUrl maps tracker targets and rejects foreign hosts', () => {
  assert.equal(directShopUrl('https://tracker.example/p/exampleshop/de/1234567/', rules), 'https://shop.example/product/-1234567.html');
  assert.equal(directShopUrl('https://tracker.example/p/othershop/de/1234567', rules), undefined);
  const evil = { ...rules, linkRules: [{ match: '^(.*)$', url: 'https://evil.example/$1' }] };
  assert.equal(directShopUrl('https://x', evil), undefined);
});

function relaySetup(pages: string[], extra: Record<string, ReturnType<typeof res>[]> = {}, env: Record<string, string> = {}) {
  const ctx = setup(env);
  const f = queueFetcher({
    'https://t.me/s/restockchannel': [res(pages[0] ?? '')],
    'https://t.me/s/restockchannel?after=10': pages.slice(1).map((p) => res(p)),
    ...extra,
  });
  const relay = new Relay(ctx.config, ctx.store, ctx.push, f, quiet);
  return { ...ctx, f, relay };
}

test('first poll only remembers the position, later posts alert with a direct link', async () => {
  const { relay, notifier, f } = relaySetup([post(10, RESTOCK), post(11, RESTOCK, 'https://short.example/abc123')], {
    'https://short.example/abc123': [res('', 302, { location: 'https://tracker.example/p/exampleshop/de/1234567' })],
  });
  assert.equal((await relay.poll()).alerts, 0);
  assert.equal((await relay.poll()).alerts, 1);
  assert.equal(notifier.sent[0]!.url, 'https://shop.example/product/-1234567.html');
  assert.match(notifier.sent[0]!.title, /ExampleShop/);
  const shortCall = f.calls.find((c) => c.url.startsWith('https://short.example'));
  assert.equal(shortCall?.followRedirects, false, 'shortlink is resolved without following it');
});

test('unmappable shortlink falls back to the channel post', async () => {
  const { relay, notifier } = relaySetup([post(10, RESTOCK), post(11, RESTOCK, 'https://short.example/abc123')], {
    'https://short.example/abc123': [res('', 302, { location: 'https://somewhere.example/x' })],
  });
  await relay.poll();
  await relay.poll();
  assert.equal(notifier.sent[0]!.url, 'https://t.me/restockchannel/11');
  assert.match(notifier.sent[0]!.message, /no direct shop link/);
});

test('a post seen live and via polling is reported once', async () => {
  const { relay, notifier } = relaySetup([post(10, RESTOCK), post(11, RESTOCK)]);
  await relay.poll();
  const live = postFromMessage({ id: 11, date: Date.now() / 1000, message: RESTOCK }, rules)!;
  await relay.ingest([live]);
  await relay.poll();
  assert.equal(notifier.sent.length, 1);
});

test('same shop, product and price inside the window is pushed once', async () => {
  const { relay, notifier } = relaySetup([post(10, RESTOCK), post(11, RESTOCK) + post(12, RESTOCK)]);
  await relay.poll();
  await relay.poll();
  assert.equal(notifier.sent.length, 1);
});

test('foreign shop TLDs, wrong products and sold-out posts are dropped', async () => {
  const foreign = RESTOCK.replace('exampleshop', 'exampleshop.fr');
  const pro = RESTOCK.replace('Digital Edition', 'Pro');
  const sold = 'Game Console Digital Edition\n549,99 €\nShop: exampleshop\nSold out';
  const { relay, notifier } = relaySetup([post(10, RESTOCK), post(11, foreign) + post(12, pro) + post(13, sold)]);
  await relay.poll();
  await relay.poll();
  assert.equal(notifier.sent.length, 0);
});

test('RELAY_PUSH=false logs the post but sends nothing', async () => {
  const { relay, notifier, store } = relaySetup([post(10, RESTOCK), post(11, RESTOCK)], {}, { RELAY_PUSH: 'false' });
  await relay.poll();
  assert.equal((await relay.poll()).alerts, 1);
  assert.equal(notifier.sent.length, 0);
  assert.match(store.recentEvents(1)[0]!.push_result ?? '', /logged only/);
});

test('a challenge from Telegram stops the relay', async () => {
  const ctx = setup();
  const f = queueFetcher({ 'https://t.me/s/restockchannel': [res('', 429)] });
  const relay = new Relay(ctx.config, ctx.store, ctx.push, f, quiet);
  assert.ok((await relay.poll()).stopped);
  assert.ok((await relay.poll()).stopped);
  assert.equal(f.calls.length, 1);
});

test('live message: shortlink from text link entity or button', () => {
  const base = { id: 5, date: 1_800_000_000, message: RESTOCK };
  assert.equal(postFromMessage({ ...base, entities: [{ url: 'https://short.example/abc123' }] }, rules)?.shortLink, 'https://short.example/abc123');
  assert.equal(
    postFromMessage({ ...base, replyMarkup: { rows: [{ buttons: [{ url: 'https://short.example/xyz789' }] }] } }, rules)?.shortLink,
    'https://short.example/xyz789',
  );
  assert.equal(postFromMessage({ ...base, message: undefined }, rules), undefined);
});
