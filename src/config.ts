import { readFileSync } from 'node:fs';
import { assertPatterns } from './adapters/common.js';
import type { SourceConfig } from './types.js';

/**
 * How posts of a public restock channel are read and filtered.
 * Everything product- or tracker-specific lives here, not in code.
 */
export interface RelayRules {
  /** Product filter for post titles (same semantics as SourceConfig.include/exclude). */
  include?: string[];
  exclude?: string[];
  /** A post only counts as a restock if this matches its text … */
  restockPattern: string;
  /** … and this does not. */
  soldOutPattern?: string;
  /** Extracts the shop name from the post text (first capture group). */
  shopPattern?: string;
  /** Title is treated as refurbished when this matches. */
  refurbishedPattern?: string;
  /** Allowed shop TLDs, e.g. ["de"]. A shop named "amazon.fr" is dropped. Empty = all. */
  allowedShopTlds?: string[];
  /** Display names per lowercase shop key. */
  shopNames?: Record<string, string>;
  /** Tracker shortlinks in posts, e.g. "^https://short\\.example/[A-Za-z0-9_-]{3,32}$". */
  shortlinkPattern?: string;
  /**
   * Rules that turn the shortlink's redirect target into a direct shop URL.
   * `match` is a regex on the target, `url` a template with $1…$9.
   * The resulting host must be in `allowedLinkHosts`.
   */
  linkRules?: { match: string; url: string }[];
  /** Hosts a push link may point to (direct shop links built by linkRules). */
  allowedLinkHosts?: string[];
}

export interface AppConfig {
  enabled: boolean;
  dataDir: string;
  maxPriceEur: number;
  dealPriceEur: number;
  budgetNewEur: number;
  budgetRefurbEur: number;
  notifyOverBudget: boolean;
  sources: SourceConfig[];
  /** Hosts the service may fetch from. Built from sources + relay; nothing else is ever requested. */
  allowedHosts: ReadonlySet<string>;
  minIntervalSec: number;
  requestTimeoutMs: number;
  userAgent: string;
  locale: string;
  timeZone: string;
  port: number;
  bindHost?: string;
  adminToken?: string;
  haWebhookUrl?: string;
  ntfyUrl?: string;
  ntfyToken?: string;
  relay: {
    enabled: boolean;
    channel: string;
    intervalSec: number;
    dedupeWindowSec: number;
    /** false: only log posts (for timing comparisons), never push. */
    push: boolean;
    /** true: relay alerts are quiet unless they are deals. */
    quiet: boolean;
    rules: RelayRules;
  };
  /** Telegram live reception; undefined = not configured (web preview only). */
  telegram?: { apiId: number; apiHash: string; sessionFile: string };
}

const DEFAULT_RELAY_RULES: RelayRules = {
  restockPattern: '\\bback in stock\\b|\\bavailable (?:again|now)\\b|\\bwieder verfügbar\\b|\\bjetzt verfügbar\\b',
  soldOutPattern: 'sold out|out of stock|not (?:in stock|available)|\\bunavailable\\b|ausverkauft|nicht (?:mehr )?(?:verfügbar|lieferbar)',
  shopPattern: 'Shop:\\s*([A-Za-z0-9 ._-]+)',
  refurbishedPattern: 'refurb|renewed|generalüberholt|zertifiziert',
};

function num(v: string | undefined, fallback: number): number {
  if (v === undefined || v.trim() === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`invalid number in configuration: ${v}`);
  return n;
}

function list(v: string | undefined): Set<string> {
  return new Set((v ?? '').split(',').map((s) => s.trim()).filter(Boolean));
}

function optionalHttpsUrl(name: string, v: string | undefined): string | undefined {
  if (!v) return undefined;
  const u = new URL(v);
  if (u.protocol !== 'https:') throw new Error(`${name} must use https`);
  return u.toString();
}

function telegramConfig(env: NodeJS.ProcessEnv): AppConfig['telegram'] {
  const id = env.TG_API_ID?.trim();
  const hash = env.TG_API_HASH?.trim();
  if (!id && !hash) return undefined;
  if (!id || !/^\d{3,12}$/.test(id)) throw new Error('TG_API_ID must be a number');
  if (!hash || !/^[0-9a-f]{32}$/i.test(hash)) throw new Error('TG_API_HASH must be 32 hex characters');
  return { apiId: Number(id), apiHash: hash, sessionFile: env.TG_SESSION_FILE ?? `${env.DATA_DIR ?? './data'}/telegram.session` };
}

function relayChannel(v: string): string {
  if (!/^[A-Za-z0-9_]{4,32}$/.test(v)) throw new Error('RELAY_CHANNEL: Telegram channel name only, without @ or URL');
  return v;
}

export function validateSource(s: SourceConfig): void {
  if (!/^[a-z0-9-]+$/.test(s.id)) throw new Error(`invalid source id ${s.id}`);
  for (const field of ['url', 'buyUrl'] as const) {
    const u = new URL(s[field]);
    if (u.protocol !== 'https:') throw new Error(`${s.id}.${field}: only https is allowed`);
    if (u.port !== '') throw new Error(`${s.id}.${field}: custom ports are not allowed`);
  }
  if (s.adapter !== 'jsonld') throw new Error(`${s.id}: unknown adapter ${String(s.adapter)}`);
  if (!Number.isFinite(s.intervalSec) || s.intervalSec <= 0) throw new Error(`${s.id}: intervalSec must be > 0`);
  assertPatterns(`${s.id}.include`, s.include);
  assertPatterns(`${s.id}.exclude`, s.exclude);
  assertPatterns(`${s.id}.sellerPattern`, s.sellerPattern ? [s.sellerPattern] : undefined);
}

function validateRelayRules(r: RelayRules): void {
  assertPatterns('relay.include', r.include);
  assertPatterns('relay.exclude', r.exclude);
  for (const k of ['restockPattern', 'soldOutPattern', 'shopPattern', 'refurbishedPattern', 'shortlinkPattern'] as const) {
    assertPatterns(`relay.${k}`, r[k] ? [r[k]] : undefined);
  }
  if (r.shortlinkPattern && !r.shortlinkPattern.startsWith('^https://')) {
    throw new Error('relay.shortlinkPattern must be anchored and start with ^https://');
  }
  for (const rule of r.linkRules ?? []) {
    assertPatterns('relay.linkRules.match', [rule.match]);
    if (!rule.url.startsWith('https://')) throw new Error('relay.linkRules.url must start with https://');
  }
}

export interface FileConfig {
  sources: SourceConfig[];
  relay?: Partial<RelayRules>;
}

export function loadFileConfig(path: string): FileConfig {
  const raw = JSON.parse(readFileSync(path, 'utf8')) as FileConfig;
  if (!Array.isArray(raw.sources)) throw new Error('sources.json: field "sources" is missing');
  const ids = new Set<string>();
  for (const s of raw.sources) {
    validateSource(s);
    if (ids.has(s.id)) throw new Error(`duplicate source id ${s.id}`);
    ids.add(s.id);
  }
  return raw;
}

/** Hostnames of a shortlink pattern like ^https://short\.example/… */
function hostOfPattern(pattern: string): string | undefined {
  const m = pattern.match(/^\^https:\/\/((?:[a-z0-9-]+\\\.)+[a-z]{2,})\//i);
  return m?.[1]?.replace(/\\\./g, '.').toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const minIntervalSec = Math.max(num(env.MIN_INTERVAL_SEC, 30), 10);
  const enabledOverrides = list(env.SOURCES_ENABLE);
  const disabledOverrides = list(env.SOURCES_DISABLE);
  const file = loadFileConfig(env.SOURCES_FILE ?? 'config/sources.json');
  const sources = file.sources.map((s) => ({
    ...s,
    intervalSec: Math.max(s.intervalSec, minIntervalSec),
    enabled: disabledOverrides.has(s.id) ? false : enabledOverrides.has(s.id) ? true : s.enabled,
  }));
  const rules: RelayRules = { ...DEFAULT_RELAY_RULES, ...file.relay } as RelayRules;
  validateRelayRules(rules);

  const relayEnabled = (env.RELAY_ENABLED ?? 'false') === 'true';
  const channel = relayEnabled ? relayChannel(env.RELAY_CHANNEL ?? '') : (env.RELAY_CHANNEL ?? 'disabled');

  const allowedHosts = new Set<string>();
  for (const s of sources) allowedHosts.add(new URL(s.url).hostname);
  if (relayEnabled) {
    allowedHosts.add('t.me');
    const shortHost = rules.shortlinkPattern ? hostOfPattern(rules.shortlinkPattern) : undefined;
    if (rules.shortlinkPattern && !shortHost) throw new Error('relay.shortlinkPattern: could not read the host (escape dots as \\.)');
    if (shortHost) allowedHosts.add(shortHost);
  }

  const adminToken = env.ADMIN_TOKEN?.trim() || undefined;
  if (adminToken && adminToken.length < 32) throw new Error('ADMIN_TOKEN must have at least 32 characters');
  return {
    enabled: (env.MONITOR_ENABLED ?? 'true') !== 'false',
    dataDir: env.DATA_DIR ?? './data',
    maxPriceEur: num(env.MAX_PRICE_EUR, 650),
    dealPriceEur: num(env.DEAL_PRICE_EUR, 500),
    budgetNewEur: num(env.BUDGET_NEW_EUR, num(env.MAX_PRICE_EUR, 650)),
    budgetRefurbEur: num(env.BUDGET_REFURB_EUR, num(env.BUDGET_NEW_EUR, num(env.MAX_PRICE_EUR, 650))),
    notifyOverBudget: (env.NOTIFY_OVER_BUDGET ?? 'true') !== 'false',
    sources,
    allowedHosts,
    minIntervalSec,
    requestTimeoutMs: num(env.REQUEST_TIMEOUT_MS, 8000),
    // Fixed, honest User-Agent. Only an optional contact (URL or e-mail) can be appended. ASCII only.
    userAgent: `Mozilla/5.0 (compatible; restock-push/0.1; personal stock notifier, low frequency${
      env.USER_AGENT_CONTACT ? `; +${env.USER_AGENT_CONTACT.replace(/[^\x21-\x7e]/g, '').slice(0, 100)}` : ''
    })`,
    locale: env.LOCALE ?? 'en-GB',
    timeZone: env.TZ_DISPLAY ?? 'Europe/Berlin',
    port: num(env.PORT, 8080),
    bindHost: env.BIND_HOST?.trim() || undefined,
    adminToken,
    haWebhookUrl: optionalHttpsUrl('HA_WEBHOOK_URL', env.HA_WEBHOOK_URL),
    ntfyUrl: optionalHttpsUrl('NTFY_URL', env.NTFY_URL),
    ntfyToken: env.NTFY_TOKEN?.trim() || undefined,
    relay: {
      enabled: relayEnabled,
      channel,
      intervalSec: Math.max(num(env.RELAY_INTERVAL_SEC, 15), 10),
      dedupeWindowSec: num(env.RELAY_DEDUPE_SEC, 90),
      push: (env.RELAY_PUSH ?? 'true') !== 'false',
      quiet: (env.RELAY_QUIET ?? 'false') === 'true',
      rules,
    },
    telegram: relayEnabled ? telegramConfig(env) : undefined,
  };
}
