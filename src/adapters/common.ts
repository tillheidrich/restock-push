import type { FetchResult, ParsedObservation, SourceConfig } from '../types.js';

const CHALLENGE_MARKERS = [
  /challenge-platform/i,
  /cf-chl-/i,
  /just a moment\.\.\./i,
  /captcha/i,
  /access denied/i,
  /px-captcha|perimeterx/i,
  /datadome/i,
];

/**
 * Detects responses after which a source is stopped for good:
 * bot protection, rate limit, denied access, wrong URL. There is no workaround path.
 */
export function detectBlock(res: FetchResult, expected?: RegExp): string | undefined {
  if (res.headers['cf-mitigated']) return `bot protection active (cf-mitigated: ${res.headers['cf-mitigated']})`;
  if (res.status === 429) return `HTTP 429 rate limited${res.headers['retry-after'] ? ` (Retry-After ${res.headers['retry-after']})` : ''}`;
  if (res.status === 403 || res.status === 401) return `HTTP ${res.status} access denied`;
  // Some CDNs (e.g. Akamai) answer automated clients with a bare 400.
  if (res.status === 400) return 'HTTP 400 request rejected (likely bot protection)';
  if (res.status === 404 || res.status === 410) return `HTTP ${res.status} check the product URL (configuration error)`;
  // Body markers only count when the expected content is missing: a channel post or product text
  // that merely mentions "captcha" must not stop a source.
  if (expected && expected.test(res.body)) return undefined;
  const head = res.body.slice(0, 20000);
  if ((res.status === 503 || res.status === 200) && head.length < 20000 && CHALLENGE_MARKERS.some((r) => r.test(head))) {
    return 'challenge/CAPTCHA page detected';
  }
  return undefined;
}

/** Hard ceiling for any delay, also for Retry-After. */
export const MAX_DELAY_SEC = 30 * 60;

/** Retry-After as seconds (delta or HTTP date), clamped to 0…MAX_DELAY_SEC; undefined if absent or invalid. */
export function parseRetryAfter(v: string | undefined, now = Date.now()): number | undefined {
  if (!v || /^\s*-/.test(v)) return undefined;
  let sec = /^\d+$/.test(v.trim()) ? Number(v.trim()) : (Date.parse(v) - now) / 1000;
  if (!Number.isFinite(sec)) return undefined;
  sec = Math.max(0, Math.min(sec, MAX_DELAY_SEC));
  return sec;
}

/**
 * Parses "549.99", "549,99", "1.234,56", "1,234.56", "899", "549,-" (optionally with € / EUR).
 * Returns undefined if nothing sensible is found.
 */
export function parseDecimal(raw: string | number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  const s = raw.replace(/\s|€|EUR/gi, '').replace(/,-$/, '');
  if (!/^\d[\d.,]*$/.test(s)) return undefined;
  const seps = s.match(/[.,]/g) ?? [];
  const lastSep = Math.max(s.lastIndexOf('.'), s.lastIndexOf(','));
  const tail = lastSep >= 0 ? s.length - lastSep - 1 : 0;
  let decimal: boolean;
  if (seps.length === 0) decimal = false;
  else if (new Set(seps).size === 2) decimal = true; // "1.234,56" / "1,234.56": the last one is the decimal separator
  else if (seps.length > 1) decimal = false; // "1.234.567": thousands only
  else decimal = tail !== 3; // single separator: 1–2 digits (or more than 3) = decimals, exactly 3 = thousands
  const n = decimal ? Number(`${s.slice(0, lastSep).replace(/[.,]/g, '')}.${s.slice(lastSep + 1)}`) : Number(s.replace(/[.,]/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

function compile(patterns: string[] | undefined): RegExp[] {
  return (patterns ?? []).map((p) => new RegExp(p, 'i'));
}

/** Validates a regex list at startup so a typo fails fast instead of at alert time. */
export function assertPatterns(where: string, patterns: string[] | undefined): void {
  for (const p of patterns ?? []) {
    try {
      new RegExp(p, 'i');
    } catch {
      throw new Error(`${where}: invalid regex ${JSON.stringify(p)}`);
    }
  }
}

/** Returns a reason when the title is not the wanted product, otherwise undefined. */
export function checkProduct(title: string | undefined, rules: { include?: string[]; exclude?: string[] }): string | undefined {
  if (!title) return rules.include?.length ? 'no product title' : undefined;
  for (const re of compile(rules.include)) if (!re.test(title)) return `does not match ${re.source}: ${title}`;
  for (const re of compile(rules.exclude)) if (re.test(title)) return `excluded by ${re.source}: ${title}`;
  return undefined;
}

export function decodeEntities(s: string): string {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&reg;/g, '®')
    .replace(/&#(\d+);/g, (_, n: string) => {
      const cp = Number(n);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/g, '&');
}

export function metaContent(html: string, key: string): string | undefined {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`<meta[^>]+(?:name|property)=["']${escaped}["'][^>]*>`, 'i');
  const tag = html.match(re)?.[0];
  const content = tag?.match(/content=["']([^"']*)["']/i)?.[1];
  return content !== undefined ? decodeEntities(content).trim() : undefined;
}

export function pageTitle(html: string): string | undefined {
  const og = metaContent(html, 'og:title');
  if (og) return og;
  const t = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1];
  return t ? decodeEntities(t).replace(/\s+/g, ' ').trim() : undefined;
}

export function errorObservation(detail: string): ParsedObservation {
  return { state: 'ERROR', detail };
}

export type Adapter = (res: FetchResult, source: SourceConfig, now: Date) => ParsedObservation;
