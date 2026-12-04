import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type AppConfig, type FileConfig } from '../src/config.js';
import { Store } from '../src/db.js';
import type { Fetcher } from '../src/http.js';
import { PushHub, type Notifier, type PushMessage } from '../src/push.js';
import type { FetchResult, SourceConfig } from '../src/types.js';

export const SOURCE: SourceConfig = {
  id: 'shop-console',
  merchant: 'Example Shop',
  model: 'Console Digital',
  condition: 'new',
  adapter: 'jsonld',
  url: 'https://shop.example/product/console-digital-1234567.html',
  buyUrl: 'https://shop.example/product/console-digital-1234567.html',
  include: ['console'],
  exclude: ['\\bpro\\b', 'controller(?!.*bundle)'],
  sellerPattern: 'example shop',
  shippingEur: 0,
  intervalSec: 30,
  enabled: true,
};

export const RELAY_RULES: NonNullable<FileConfig['relay']> = {
  include: ['console'],
  exclude: ['\\bpro\\b'],
  restockPattern: 'back in stock|wieder verfügbar',
  soldOutPattern: 'sold out',
  shopPattern: 'Shop:\\s*([A-Za-z0-9 ._-]+)',
  refurbishedPattern: 'refurb',
  allowedShopTlds: ['de'],
  shopNames: { exampleshop: 'ExampleShop' },
  shortlinkPattern: '^https://short\\.example/[A-Za-z0-9_-]{3,32}$',
  linkRules: [{ match: '^https://tracker\\.example/p/exampleshop/de/(\\d{5,9})/?$', url: 'https://shop.example/product/-$1.html' }],
  allowedLinkHosts: ['shop.example'],
};

export function makeConfig(env: Record<string, string> = {}, file: Partial<FileConfig> = {}): AppConfig {
  const dir = mkdtempSync(join(tmpdir(), 'restock-'));
  const path = join(dir, 'sources.json');
  writeFileSync(path, JSON.stringify({ sources: [SOURCE], relay: RELAY_RULES, ...file }));
  return loadConfig({
    SOURCES_FILE: path,
    DATA_DIR: dir,
    MAX_PRICE_EUR: '650',
    DEAL_PRICE_EUR: '500',
    BUDGET_NEW_EUR: '600',
    BUDGET_REFURB_EUR: '450',
    RELAY_ENABLED: 'true',
    RELAY_CHANNEL: 'restockchannel',
    LOCALE: 'en-GB',
    ...env,
  });
}

export function res(body: string, status = 200, headers: Record<string, string> = {}): FetchResult {
  return { status, body, headers, finalUrl: 'https://shop.example/', requestStartMs: Date.now(), responseReceivedMs: Date.now() };
}

export function productPage(opts: { availability?: string; price?: number | string; name?: string; sku?: string; seller?: string } = {}): string {
  const ld = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: opts.name ?? 'Game Console Digital Edition',
    sku: opts.sku ?? '1234567',
    offers: {
      '@type': 'Offer',
      availability: `https://schema.org/${opts.availability ?? 'InStock'}`,
      price: opts.price ?? 549.99,
      priceCurrency: 'EUR',
      seller: { name: opts.seller ?? 'Example Shop' },
    },
  };
  return `<html><head><title>x</title><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body></body></html>`;
}

export class RecordingNotifier implements Notifier {
  readonly channel = 'test';
  readonly sent: PushMessage[] = [];
  async send(msg: PushMessage) {
    this.sent.push(msg);
    return { channel: this.channel, accepted: true, status: 200, ms: 1 };
  }
}

export function setup(env: Record<string, string> = {}, file: Partial<FileConfig> = {}, shadow = false) {
  const config = makeConfig(env, file);
  const store = new Store(':memory:');
  const notifier = new RecordingNotifier();
  const push = new PushHub([notifier], shadow);
  return { config, store, notifier, push };
}

/** Fetcher that serves queued responses per URL (last one repeats). */
export function queueFetcher(map: Record<string, (FetchResult | Error)[]>): Fetcher & { calls: { url: string; followRedirects?: boolean }[] } {
  const calls: { url: string; followRedirects?: boolean }[] = [];
  const f = (async (url: string, opts: { followRedirects?: boolean }) => {
    calls.push({ url, followRedirects: opts.followRedirects });
    const q = map[url];
    if (!q || q.length === 0) throw new Error(`unexpected fetch ${url}`);
    const next = q.length > 1 ? q.shift()! : q[0]!;
    if (next instanceof Error) throw next;
    return next;
  }) as unknown as Fetcher & { calls: typeof calls };
  f.calls = calls;
  return f;
}
