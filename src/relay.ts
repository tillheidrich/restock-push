import { checkProduct, decodeEntities, detectBlock, MAX_DELAY_SEC, parseDecimal, parseRetryAfter } from './adapters/common.js';
import type { AppConfig, RelayRules } from './config.js';
import type { Store } from './db.js';
import { FetchError, type Fetcher } from './http.js';
import { deliver, haltReason } from './monitor.js';
import { formatMoney, shopTag, type PushHub, type PushMessage } from './push.js';
import { evaluatePrice } from './rules.js';
import type { ParsedObservation, SourceConfig } from './types.js';

/**
 * Relay for a public restock channel on Telegram. Polls the web preview t.me/s/<channel>
 * without an account; the faster live path (telegram-live.ts) feeds the same ingest().
 * Read-only: it never posts anything to Telegram.
 */

export interface ChannelPost {
  id: number;
  postedAt: string;
  title: string;
  priceEur?: number;
  shop?: string;
  restock: boolean;
  shortLink?: string;
}

function textOf(html: string): string {
  return decodeEntities(html.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/\r/g, ''));
}

/** Parses "599,99 €", "€599.99", "1.234,56 €", "1,234.56 €", "899 €" and "549,- €" (needs a € sign or EUR). */
export function parseEuro(s: string): number | undefined {
  const m =
    s.match(/((?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2}|,-)?)\s*(?:€|\bEUR\b)/i) ?? s.match(/(?:€|\bEUR\b)\s*((?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?)/i);
  return m ? parseDecimal(m[1]) : undefined;
}

/** Reads title, price, shop and status from the post text (same logic for web preview and live). */
export function parsePostText(text: string, rules: RelayRules): Pick<ChannelPost, 'title' | 'priceEur' | 'shop' | 'restock'> {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  // Title = first line that contains letters; leading status emoji and symbols are dropped.
  const title = (lines.find((l) => /\p{L}/u.test(l)) ?? '').replace(/^[^\p{L}\p{N}]+/u, '').trim();
  const priceLine = lines.find((l) => parseEuro(l) !== undefined);
  const shop = rules.shopPattern ? text.match(new RegExp(rules.shopPattern, 'i'))?.[1]?.trim().toLowerCase() : undefined;
  // Sold-out wording wins over restock wording.
  const restock =
    new RegExp(rules.restockPattern, 'iu').test(text) && !(rules.soldOutPattern && new RegExp(rules.soldOutPattern, 'iu').test(text));
  return { title, priceEur: priceLine ? parseEuro(priceLine) : undefined, shop, restock };
}

/** Finds the first link in `candidates` that matches the shortlink pattern. */
export function pickShortLink(candidates: (string | undefined)[], rules: RelayRules): string | undefined {
  if (!rules.shortlinkPattern) return undefined;
  const re = new RegExp(rules.shortlinkPattern);
  return candidates.find((c): c is string => typeof c === 'string' && re.test(c));
}

/** Splits the web preview into posts. Third-party content is only ever read as text. */
export function parseChannelPage(html: string, channel: string, rules: RelayRules): ChannelPost[] {
  const posts: ChannelPost[] = [];
  const parts = html.split('tgme_widget_message_wrap').slice(1);
  const postRe = new RegExp(`data-post="${channel}/(\\d+)"`, 'i');
  for (const part of parts) {
    const id = Number(part.match(postRe)?.[1]);
    if (!Number.isInteger(id) || id <= 0) continue;
    const textHtml = part.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/)?.[1] ?? '';
    const postedAt = part.match(/<time datetime="([^"]+)"/)?.[1] ?? '';
    const hrefs = [...part.matchAll(/href="(https:\/\/[^"]+)"/g)].map((m) => decodeEntities(m[1] ?? ''));
    posts.push({ id, postedAt, shortLink: pickShortLink(hrefs, rules), ...parsePostText(textOf(textHtml), rules) });
  }
  return posts.sort((a, b) => a.id - b.id);
}

/** Builds a direct shop URL from the shortlink's redirect target. undefined = no safe mapping. */
export function directShopUrl(target: string, rules: RelayRules): string | undefined {
  const allowed = new Set(rules.allowedLinkHosts ?? []);
  for (const rule of rules.linkRules ?? []) {
    const m = target.match(new RegExp(rule.match));
    if (!m) continue;
    const url = rule.url.replace(/\$(\d)/g, (_, i: string) => encodeURIComponent(m[Number(i)] ?? ''));
    try {
      const u = new URL(url);
      if (u.protocol === 'https:' && allowed.has(u.hostname)) return u.toString();
    } catch {
      // invalid template result: ignore
    }
  }
  return undefined;
}

export interface RelayResult {
  nextDelaySec: number;
  alerts: number;
  stopped?: string;
}

export class Relay {
  private readonly log: (m: string) => void;
  private readonly now: () => Date;
  /** Post IDs already handled (shared by live and polling). */
  private readonly handled = new Set<number>();
  /** Whether the live path is connected; then polling is only a safety net. */
  liveConnected = false;

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly push: PushHub,
    private readonly fetcher: Fetcher,
    o: { log?: (m: string) => void; now?: () => Date } = {},
  ) {
    this.log = o.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
    this.now = o.now ?? (() => new Date());
  }

  private get opts() {
    return this.config.relay;
  }

  private get sourceId(): string {
    return `relay-${this.opts.channel}`;
  }

  haltReason(): string | undefined {
    return haltReason(this.config, this.store);
  }

  async poll(): Promise<RelayResult> {
    const halt = this.haltReason();
    if (halt) return { nextDelaySec: this.opts.intervalSec, alerts: 0, stopped: halt };
    const row = this.store.getSource(this.sourceId);
    if (row.blocked_reason) return { nextDelaySec: this.opts.intervalSec, alerts: 0, stopped: row.blocked_reason };

    const lastId = Number(this.store.getFlag(`${this.sourceId}:last_id`) ?? '0');
    const url = `https://t.me/s/${this.opts.channel}${lastId > 0 ? `?after=${lastId}` : ''}`;
    const t0 = performance.now();
    const requestStart = new Date();
    let res;
    try {
      res = await this.fetcher(url, { timeoutMs: this.config.requestTimeoutMs, userAgent: this.config.userAgent });
    } catch (err) {
      if (err instanceof FetchError && err.kind === 'redirect-blocked') return this.block(`redirect to a host outside the allowlist: ${err.message}`);
      return this.error(err instanceof FetchError ? `${err.kind}: ${err.message}` : (err as Error).message);
    }
    const fetchMs = performance.now() - t0;
    const blocked = detectBlock(res, /tgme_widget_message|tgme_channel_info/);
    if (blocked) return this.block(blocked);
    if (res.status !== 200) return this.error(`HTTP ${res.status}`, parseRetryAfter(res.headers['retry-after']));

    const posts = parseChannelPage(res.body, this.opts.channel, this.opts.rules).filter((p) => p.id > lastId && !this.handled.has(p.id));
    this.store.addObservation({
      sourceId: this.sourceId,
      state: 'UNKNOWN',
      httpStatus: res.status,
      detail: `${posts.length} new posts`,
      timing: {
        requestStart: requestStart.toISOString(),
        responseReceived: new Date(res.responseReceivedMs).toISOString(),
        parsed: new Date().toISOString(),
        fetchMs,
        parseMs: 0,
      },
    });
    this.store.updateSource(this.sourceId, { consecutive_errors: 0, last_success_at: new Date().toISOString(), last_error: null, last_state: 'UNKNOWN' });

    if (posts.length === 0) return { nextDelaySec: this.pollDelay(), alerts: 0 };
    // First run: remember the position, never alert on old posts.
    if (lastId === 0) {
      const maxId = Math.max(...posts.map((p) => p.id));
      posts.forEach((p) => this.handled.add(p.id));
      this.store.setFlag(`${this.sourceId}:last_id`, String(maxId));
      this.log(`relay ${this.opts.channel}: starting at post ${maxId}`);
      return { nextDelaySec: this.pollDelay(), alerts: 0 };
    }
    // Only polling advances last_id, so posts the live path missed are still picked up here.
    this.store.setFlag(`${this.sourceId}:last_id`, String(Math.max(lastId, ...posts.map((p) => p.id))));
    const alerts = await this.ingest(posts, t0);
    return { nextDelaySec: this.pollDelay(), alerts };
  }

  private pollDelay(): number {
    return this.liveConnected ? Math.max(this.opts.intervalSec, 60) : this.opts.intervalSec;
  }

  /**
   * Shared entry for live and polling. Marks every ID synchronously before anything is awaited,
   * so a post is never reported twice.
   */
  async ingest(posts: ChannelPost[], detectT0: number = performance.now()): Promise<number> {
    if (this.haltReason()) return 0;
    const fresh = posts.filter((p) => !this.handled.has(p.id));
    for (const p of fresh) this.handled.add(p.id);
    if (this.handled.size > 2000) {
      const keep = [...this.handled].sort((a, b) => b - a).slice(0, 1000);
      this.handled.clear();
      keep.forEach((id) => this.handled.add(id));
    }
    if (fresh.length === 0) return 0;
    let alerts = 0;
    for (const post of fresh) {
      if (await this.handle(post, detectT0)) alerts++;
    }
    return alerts;
  }

  /** Decision runs synchronously before the first await (no duplicate alerts). */
  private async handle(post: ChannelPost, detectT0: number): Promise<boolean> {
    const rules = this.opts.rules;
    if (!post.restock || this.haltReason()) return false;
    const tlds = rules.allowedShopTlds ?? [];
    if (post.shop && tlds.length > 0) {
      const tld = post.shop.match(/\.([a-z]{2,6})$/)?.[1];
      if (tld && !tlds.includes(tld)) return false;
    }
    const mismatch = checkProduct(post.title, rules);
    const shopKey = post.shop ?? 'unknown';
    const merchant = rules.shopNames?.[shopKey] ?? shopKey;
    const refurbished = rules.refurbishedPattern ? new RegExp(rules.refurbishedPattern, 'i').test(post.title) : false;
    const pseudoSource: SourceConfig = {
      id: this.sourceId,
      merchant,
      adapter: 'jsonld',
      url: 'https://t.me/',
      buyUrl: `https://t.me/${this.opts.channel}/${post.id}`,
      condition: refurbished ? 'refurbished' : 'new',
      model: post.title,
      intervalSec: this.opts.intervalSec,
      enabled: true,
    };
    const obs: ParsedObservation = {
      state: 'AVAILABLE_SIGNAL',
      productTitle: post.title,
      productMismatch: mismatch,
      priceEur: post.priceEur,
      priceSource: post.priceEur !== undefined ? 'page' : 'unknown',
      seller: merchant,
      detail: `channel post #${post.id}`,
    };
    const ev = evaluatePrice(obs, pseudoSource, this.config);
    if (ev.level === 'none') return false;

    // Same product, shop and price inside the window → no second push.
    const dupKey = `${this.sourceId}:dup:${shopKey}|${post.title.toLowerCase()}|${post.priceEur ?? '?'}`;
    const lastDup = Number(this.store.getFlag(dupKey) ?? '0');
    const nowMs = this.now().getTime();
    if (nowMs - lastDup < this.opts.dedupeWindowSec * 1000) return false;
    this.store.setFlag(dupKey, String(nowMs));

    const money = (v: number | undefined) => formatMoney(v, this.config.locale);
    const lagSec = post.postedAt ? Math.round((nowMs - new Date(post.postedAt).getTime()) / 1000) : undefined;
    const eventId = this.store.addEvent({
      sourceId: this.sourceId,
      kind: 'alert',
      state: 'AVAILABLE_SIGNAL',
      priceEur: ev.totalEur,
      level: ev.level,
      message: `#${post.id} ${merchant} | ${money(ev.totalEur)} ${post.title}${lagSec !== undefined ? ` (channel +${lagSec}s)` : ''}`,
      stateChanged: post.postedAt || undefined,
    });

    // Resolve the direct link: exactly one request to the shortlink, the redirect is never followed.
    let link: string | undefined;
    let linkNote = '';
    const shortlinkFlag = `${this.sourceId}:shortlink_blocked`;
    if (post.shortLink && !this.store.getFlag(shortlinkFlag)) {
      try {
        const r = await this.fetcher(post.shortLink, { timeoutMs: 1500, userAgent: this.config.userAgent, followRedirects: false });
        // A single dead shortlink (404/410) is not a block; only access denials and challenges are.
        const blocked = r.status === 404 || r.status === 410 ? undefined : detectBlock(r);
        if (blocked) {
          // Stop-on-block also applies to the shortlink host: resolution stays off until a human resets it.
          this.store.setFlag(shortlinkFlag, blocked);
          const opsId = this.store.addEvent({ sourceId: this.sourceId, kind: 'blocked', state: 'ERROR', message: `shortlink host: ${blocked}` });
          await deliver(this.store, this.push, opsId, { title: 'Shortlink resolution stopped', message: `${blocked}\nPushes now open the channel post. Re-enable in the dashboard.`, level: 'ops', tag: `ops-${this.sourceId}-shortlink` }, performance.now());
        } else {
          const location = r.headers['location'];
          if (location) link = directShopUrl(new URL(location, post.shortLink).toString(), rules);
        }
      } catch {
        // fall back below
      }
    }
    if (!link) {
      link = pseudoSource.buyUrl;
      linkNote = 'no direct shop link, opens the channel post';
    }

    const prefix = ev.level === 'deal' ? '🚨 Deal' : ev.level === 'over' ? '💤 Over budget' : '📦 Available';
    const msg: PushMessage = {
      title: `${prefix}: ${merchant} ${money(ev.totalEur)}`,
      message: [
        `${post.title} (${pseudoSource.condition})`,
        `Price: ${money(ev.totalEur)}${ev.notes.length ? ` – ${ev.notes.join(', ')}` : ''}`,
        `Source: channel ${this.opts.channel}${lagSec !== undefined ? `, posted ${lagSec} s ago` : ''}`,
        linkNote || undefined,
        'A cart is not a reservation',
      ]
        .filter(Boolean)
        .join('\n'),
      url: link,
      level: ev.level === 'deal' ? 'deal' : ev.level === 'over' || this.opts.quiet ? 'hint' : 'normal',
      tag: shopTag(merchant),
    };
    this.log(`ALERT relay #${post.id}: ${msg.title}`);
    if (!this.opts.push) {
      this.store.completeEventPush(eventId, { pushRequested: new Date().toISOString(), result: 'logged only (timing comparison)' });
      return true;
    }
    await deliver(this.store, this.push, eventId, msg, detectT0);
    return true;
  }

  private async block(reason: string): Promise<RelayResult> {
    this.store.updateSource(this.sourceId, { blocked_reason: reason, last_error: reason });
    const eventId = this.store.addEvent({ sourceId: this.sourceId, kind: 'blocked', state: 'ERROR', message: reason });
    this.log(`relay stopped: ${reason}`);
    await deliver(
      this.store,
      this.push,
      eventId,
      { title: `Relay stopped: ${this.opts.channel}`, message: `${reason}\nNo workaround is attempted. Re-enable in the dashboard after checking.`, level: 'ops', tag: `ops-${this.sourceId}` },
      performance.now(),
    );
    return { nextDelaySec: this.opts.intervalSec, alerts: 0, stopped: reason };
  }

  private error(msg: string, retryAfterSec?: number): RelayResult {
    const row = this.store.getSource(this.sourceId);
    const n = row.consecutive_errors + 1;
    this.store.updateSource(this.sourceId, { consecutive_errors: n, last_error: msg });
    if (n === 1 || n % 10 === 0) this.log(`relay error (#${n}): ${msg}`);
    const backoff = Math.min(this.opts.intervalSec * 2 ** Math.min(n, 6), MAX_DELAY_SEC);
    return { nextDelaySec: Math.min(Math.max(backoff, retryAfterSec ?? 0), MAX_DELAY_SEC), alerts: 0 };
  }
}
