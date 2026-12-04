import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { after, before, test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import { createSafeFetch, FetchError } from '../src/http.js';
import { Monitor } from '../src/monitor.js';
import { PushHub } from '../src/push.js';
import { Relay } from '../src/relay.js';
import { createAppServer, escapeHtml, isAuthorized } from '../src/server.js';
import { TelegramLive } from '../src/telegram-live.js';
import { makeConfig, queueFetcher, SOURCE } from './helpers.js';

function fileWith(content: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), 'restock-sec-'));
  const p = join(dir, 'sources.json');
  writeFileSync(p, JSON.stringify(content));
  return p;
}

test('allowlist: only https to configured hosts, no ports, no credentials', async () => {
  const f = createSafeFetch(new Set(['shop.example']));
  for (const url of ['http://shop.example/', 'https://evil.example/', 'https://shop.example:8443/', 'https://user:pw@shop.example/', 'https://169.254.169.254/']) {
    await assert.rejects(f(url, { timeoutMs: 1000, userAgent: 't' }), (e: unknown) => e instanceof FetchError && e.kind === 'redirect-blocked', url);
  }
});

test('allowlist: every redirect hop is checked', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } })) as typeof fetch;
  try {
    const f = createSafeFetch(new Set(['shop.example']));
    await assert.rejects(f('https://shop.example/', { timeoutMs: 1000, userAgent: 't' }), (e: unknown) => e instanceof FetchError && e.kind === 'redirect-blocked');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('allowlist is built from sources and relay only', () => {
  const c = makeConfig();
  assert.deepEqual([...c.allowedHosts].sort(), ['shop.example', 'short.example', 't.me']);
  const noRelay = makeConfig({ RELAY_ENABLED: 'false' });
  assert.deepEqual([...noRelay.allowedHosts], ['shop.example']);
});

test('config rejects unsafe or broken values', () => {
  const base = { SOURCES_FILE: '', DATA_DIR: tmpdir() };
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: fileWith({ sources: [{ ...SOURCE, url: 'http://shop.example/' }] }) }), /https/);
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: fileWith({ sources: [{ ...SOURCE, id: 'Bad ID' }] }) }), /source id/);
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: fileWith({ sources: [{ ...SOURCE, include: ['('] }] }) }), /invalid regex/);
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: fileWith({ sources: [SOURCE, SOURCE] }) }), /duplicate/);
  const ok = fileWith({ sources: [SOURCE] });
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: ok, ADMIN_TOKEN: 'short' }), /32/);
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: ok, HA_WEBHOOK_URL: 'http://ha.local/api/webhook/x' }), /https/);
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: ok, RELAY_ENABLED: 'true', RELAY_CHANNEL: 'https://t.me/x' }), /channel/);
  assert.throws(
    () => loadConfig({ ...base, SOURCES_FILE: fileWith({ sources: [SOURCE], relay: { shortlinkPattern: 'short\\.example/.*' } }), RELAY_ENABLED: 'true', RELAY_CHANNEL: 'chan_name' }),
    /anchored/,
  );
  assert.throws(() => loadConfig({ ...base, SOURCES_FILE: ok, MIN_INTERVAL_SEC: 'fast' }), /invalid number/);
});

test('interval floor cannot be configured below 10 s', () => {
  const c = makeConfig({ MIN_INTERVAL_SEC: '1' }, { sources: [{ ...SOURCE, intervalSec: 1 }] });
  assert.equal(c.sources[0]!.intervalSec, 10);
});

test('basic auth uses the token as password', () => {
  const token = 'x'.repeat(40);
  const h = (pw: string) => `Basic ${Buffer.from(`any:${pw}`).toString('base64')}`;
  assert.equal(isAuthorized(h(token), token), true);
  assert.equal(isAuthorized(h('wrong'), token), false);
  assert.equal(isAuthorized(undefined, token), false);
  assert.equal(isAuthorized('Bearer x', token), false);
});

test('escapeHtml neutralises third-party text', () => {
  assert.equal(escapeHtml('<img src=x onerror="a">'), '&lt;img src=x onerror=&quot;a&quot;&gt;');
});

const token = 'a'.repeat(40);
const auth = `Basic ${Buffer.from(`u:${token}`).toString('base64')}`;
const config = makeConfig({ ADMIN_TOKEN: token });
const store = new Store(':memory:');
const push = new PushHub([], true);
const monitor = new Monitor(config, store, push, queueFetcher({}), { log: () => {} });
const relay = new Relay(config, store, push, queueFetcher({}), { log: () => {} });
const server = createAppServer(config, store, monitor, new TelegramLive(config, relay));
before(async () => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
});
after(() => server.close());
const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

test('server: health is public and says nothing', async () => {
  const r = await fetch(`${base()}/health/ready`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'ok');
  assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'none'/);
});

test('server: admin needs auth', async () => {
  assert.equal((await fetch(`${base()}/admin`)).status, 401);
  const r = await fetch(`${base()}/admin`, { headers: { authorization: auth } });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /restock-push/);
});

test('server: cross-site posts are rejected, same-origin posts work', async () => {
  const cross = await fetch(`${base()}/admin/stop`, { method: 'POST', headers: { authorization: auth, origin: 'https://evil.example' }, redirect: 'manual' });
  assert.equal(cross.status, 403);
  assert.equal(store.getFlag('stopped'), undefined);
  const same = await fetch(`${base()}/admin/stop`, { method: 'POST', headers: { authorization: auth }, redirect: 'manual' });
  assert.equal(same.status, 303);
  assert.equal(store.getFlag('stopped'), 'true');
});

test('server: reset only accepts known sources', async () => {
  const r = await fetch(`${base()}/admin/reset`, {
    method: 'POST',
    headers: { authorization: auth, 'content-type': 'application/x-www-form-urlencoded' },
    body: 'source=unknown',
    redirect: 'manual',
  });
  assert.equal(r.status, 400);
});

test('server: oversized form bodies are refused with 413', async () => {
  const r = await fetch(`${base()}/admin/reset`, { method: 'POST', headers: { authorization: auth }, body: 'x'.repeat(10_000), redirect: 'manual' });
  assert.equal(r.status, 413);
});

test('server: Sec-Fetch-Site cross-site and Origin null are rejected', async () => {
  for (const headers of [{ 'sec-fetch-site': 'cross-site' }, { origin: 'null' }] as Record<string, string>[]) {
    const r = await fetch(`${base()}/admin/start`, { method: 'POST', headers: { authorization: auth, ...headers }, redirect: 'manual' });
    assert.equal(r.status, 403);
  }
});

test('server: third-party text in events is escaped in the rendered dashboard', async () => {
  store.addEvent({ sourceId: 'relay-restockchannel', kind: 'alert', state: 'X', message: '<script>alert(1)</script>' });
  const html = await (await fetch(`${base()}/admin`, { headers: { authorization: auth } })).text();
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;alert/);
});

test('server: no admin without a token', async () => {
  const c = makeConfig();
  const s = createAppServer(c, store, monitor, new TelegramLive(c, relay));
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  try {
    const r = await fetch(`http://127.0.0.1:${(s.address() as AddressInfo).port}/admin`, { headers: { authorization: auth } });
    assert.equal(r.status, 404);
  } finally {
    s.close();
  }
});
