import { MAX_DELAY_SEC, parseRetryAfter } from './adapters/common.js';
import { adapters } from './adapters/index.js';
import type { AppConfig } from './config.js';
import type { Store } from './db.js';
import { FetchError, type Fetcher } from './http.js';
import { formatMoney, shopTag, type PushHub, type PushMessage } from './push.js';
import { evaluatePrice, isAvailable } from './rules.js';
import type { FetchResult, ParsedObservation, SourceConfig, StockState } from './types.js';

export interface CheckResult {
  state: StockState;
  nextDelaySec: number;
  stopped?: string;
  alerted?: boolean;
}

export const MAX_BACKOFF_SEC = MAX_DELAY_SEC;

/** ±20 % so requests to different sources don't line up on the same second. */
export function jitter(sec: number, rnd: () => number = Math.random): number {
  const safe = Number.isFinite(sec) ? Math.min(Math.max(sec, 1), MAX_DELAY_SEC) : MAX_DELAY_SEC;
  return safe * (0.8 + rnd() * 0.4);
}

/** Responses for the same URL are shared for this long instead of fetching the page again. */
export const SHARE_FETCH_SEC = 25;

/** Global halt shared by monitor and relay. */
export function haltReason(config: AppConfig, store: Store): string | undefined {
  if (!config.enabled) return 'MONITOR_ENABLED=false';
  if (store.getFlag('purchase_confirmed')) return 'purchase confirmed';
  if (store.getFlag('stopped')) return 'stopped manually';
  return undefined;
}

export class Monitor {
  private readonly log: (msg: string) => void;
  private readonly sharedFetches = new Map<string, { atMs: number; result: Promise<FetchResult>; usedBy: Set<string> }>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly push: PushHub,
    private readonly fetcher: Fetcher,
    opts: { log?: (msg: string) => void } = {},
  ) {
    this.log = opts.log ?? ((m) => console.log(`${new Date().toISOString()} ${m}`));
  }

  haltReason(): string | undefined {
    return haltReason(this.config, this.store);
  }

  /**
   * Several sources on the same page share one fetch. Each source still gets fresh data per tick;
   * only other sources of the same page reuse it.
   */
  private fetchShared(url: string, sourceId: string): Promise<FetchResult> {
    const nowMs = Date.now();
    const hit = this.sharedFetches.get(url);
    if (hit && nowMs - hit.atMs < SHARE_FETCH_SEC * 1000 && !hit.usedBy.has(sourceId)) {
      hit.usedBy.add(sourceId);
      return hit.result;
    }
    const result = this.fetcher(url, { timeoutMs: this.config.requestTimeoutMs, userAgent: this.config.userAgent });
    this.sharedFetches.set(url, { atMs: nowMs, result, usedBy: new Set([sourceId]) });
    result.catch(() => {
      if (this.sharedFetches.get(url)?.result === result) this.sharedFetches.delete(url);
    });
    return result;
  }

  async check(source: SourceConfig): Promise<CheckResult> {
    const halt = this.haltReason();
    if (halt) return { state: 'UNKNOWN', nextDelaySec: source.intervalSec, stopped: halt };
    const row = this.store.getSource(source.id);
    if (row.blocked_reason) return { state: 'ERROR', nextDelaySec: source.intervalSec, stopped: row.blocked_reason };

    const requestStart = new Date();
    const t0 = performance.now();
    let res: FetchResult;
    try {
      res = await this.fetchShared(source.url, source.id);
    } catch (err) {
      const fetchMs = performance.now() - t0;
      const msg = err instanceof FetchError ? `${err.kind}: ${err.message}` : `error: ${(err as Error).message}`;
      if (err instanceof FetchError && err.kind === 'redirect-blocked') {
        return this.block(source, `redirect to a host outside the allowlist: ${err.message}`);
      }
      this.store.addObservation({
        sourceId: source.id,
        state: 'ERROR',
        detail: msg,
        timing: { requestStart: requestStart.toISOString(), responseReceived: '', parsed: '', fetchMs, parseMs: 0 },
      });
      return this.recordError(source, msg);
    }
    const fetchMs = performance.now() - t0;
    const responseReceived = new Date(res.responseReceivedMs);

    const t1 = performance.now();
    let obs: ParsedObservation;
    try {
      obs = adapters[source.adapter](res, source, new Date());
    } catch (err) {
      obs = { state: 'ERROR', detail: `parser error: ${(err as Error).message}` };
    }
    const parseMs = performance.now() - t1;
    this.store.addObservation({
      sourceId: source.id,
      state: obs.state,
      httpStatus: res.status,
      priceEur: obs.priceEur,
      detail: obs.detail,
      timing: { requestStart: requestStart.toISOString(), responseReceived: responseReceived.toISOString(), parsed: new Date().toISOString(), fetchMs, parseMs },
    });

    if (obs.blocked) return this.block(source, obs.blocked);
    if (obs.state === 'ERROR') {
      return this.recordError(source, obs.detail, parseRetryAfter(res.headers['retry-after']));
    }
    return this.decide(source, obs, t0);
  }

  /**
   * Decision and state update run synchronously (no await in between),
   * so parallel observations of the same source can't alert twice.
   */
  private async decide(source: SourceConfig, obs: ParsedObservation, detectT0: number): Promise<CheckResult> {
    // Re-check after the fetch: Stop or "purchase confirmed" may have been pressed meanwhile.
    const halt = this.haltReason();
    if (halt) return { state: obs.state, nextDelaySec: source.intervalSec, stopped: halt };
    const row = this.store.getSource(source.id);
    if (row.blocked_reason) return { state: 'ERROR', nextDelaySec: source.intervalSec, stopped: row.blocked_reason };
    const prev = row.last_state;
    const now = new Date();
    const patch: Parameters<Store['updateSource']>[1] = {
      last_state: obs.state,
      consecutive_errors: 0,
      last_success_at: now.toISOString(),
      last_error: null,
    };

    let message: PushMessage | undefined;
    let eventId: number | undefined;
    if (isAvailable(obs.state)) {
      const ev = evaluatePrice(obs, source, this.config);
      const key = `${source.id}|available|${ev.totalEur ?? 'unknown'}`;
      if (ev.level !== 'none' && row.last_alert_key !== key) {
        patch.last_alert_key = key;
        message = this.formatAlert(source, obs, ev.level, ev.totalEur, ev.notes, now);
        eventId = this.store.addEvent({
          sourceId: source.id,
          kind: 'alert',
          state: obs.state,
          priceEur: ev.totalEur,
          level: ev.level,
          message: `${message.title} | ${message.message}`,
          stateChanged: now.toISOString(),
        });
      } else if (ev.level === 'none' && prev !== obs.state) {
        this.store.addEvent({ sourceId: source.id, kind: 'ignored', state: obs.state, priceEur: ev.totalEur, message: ev.notes.join('; ') });
      }
    } else if (obs.state === 'UNAVAILABLE' || obs.state === 'LISTED_ONLY') {
      // Re-arm only after a confirmed sell-out. Errors never re-arm.
      patch.last_alert_key = null;
      if (prev !== obs.state && prev !== 'UNKNOWN') {
        this.store.addEvent({ sourceId: source.id, kind: 'state', state: obs.state, priceEur: obs.priceEur, message: `${prev} → ${obs.state}` });
      }
    }
    this.store.updateSource(source.id, patch);

    if (message && eventId !== undefined) {
      this.log(`ALERT ${source.id}: ${message.title}`);
      await deliver(this.store, this.push, eventId, message, detectT0);
    }
    return { state: obs.state, nextDelaySec: source.intervalSec, alerted: Boolean(message) };
  }

  formatAlert(
    source: SourceConfig,
    obs: ParsedObservation,
    level: 'deal' | 'normal' | 'over',
    totalEur: number | undefined,
    notes: string[],
    at: Date,
  ): PushMessage {
    const money = (v: number | undefined) => formatMoney(v, this.config.locale);
    const prefix = level === 'deal' ? '🚨 Deal' : level === 'over' ? '💤 Over budget' : '📦 Available';
    const lines = [
      `${source.model} (${source.condition})`,
      `Total: ${money(totalEur)}${notes.length ? ` – ${notes.join(', ')}` : ''}`,
      `Seller: ${obs.seller ?? 'unknown'}${obs.thirdPartySeller ? ' ⚠️ third party' : ''}`,
      obs.state === 'SHOP_AVAILABLE' ? 'Shop says: in stock' : 'Signal only, not confirmed by the shop',
      obs.stale ? `Note: ${obs.stale}` : undefined,
      `Detected ${at.toLocaleTimeString(this.config.locale, { timeZone: this.config.timeZone })} · a cart is not a reservation`,
    ].filter(Boolean);
    return {
      title: `${prefix}: ${source.merchant} ${money(totalEur)}`,
      message: lines.join('\n'),
      url: source.buyUrl,
      level: level === 'over' ? 'hint' : level,
      tag: shopTag(source.merchant),
    };
  }

  private recordError(source: SourceConfig, msg: string, retryAfterSec?: number): CheckResult {
    const row = this.store.getSource(source.id);
    const n = row.consecutive_errors + 1;
    this.store.updateSource(source.id, { consecutive_errors: n, last_error: msg });
    const backoff = Math.min(source.intervalSec * 2 ** Math.min(n, 6), MAX_BACKOFF_SEC);
    if (n === 1 || n % 10 === 0) this.log(`error ${source.id} (#${n}): ${msg}`);
    return { state: 'ERROR', nextDelaySec: Math.min(Math.max(backoff, retryAfterSec ?? 0), MAX_DELAY_SEC) };
  }

  private async block(source: SourceConfig, reason: string): Promise<CheckResult> {
    this.store.updateSource(source.id, { blocked_reason: reason, last_error: reason });
    const eventId = this.store.addEvent({ sourceId: source.id, kind: 'blocked', state: 'ERROR', message: reason });
    this.log(`source ${source.id} stopped: ${reason}`);
    await deliver(
      this.store,
      this.push,
      eventId,
      {
        title: `Source stopped: ${source.merchant}`,
        message: `${source.id}: ${reason}\nNo workaround is attempted. Re-enable in the dashboard after checking.`,
        level: 'ops',
        tag: `ops-${source.id}`,
      },
      performance.now(),
    );
    return { state: 'ERROR', nextDelaySec: source.intervalSec, stopped: reason };
  }

  async sendTestPush(): Promise<{ result: string; ms?: number }> {
    const t0 = performance.now();
    const msg: PushMessage = {
      title: '🧪 Test: restock-push',
      message: `Test event ${new Date().toLocaleTimeString(this.config.locale, { timeZone: this.config.timeZone })}. No real stock.\nTapping opens the first enabled product page.`,
      url: this.config.sources.find((s) => s.enabled)?.buyUrl,
      level: 'test',
      tag: 'test',
    };
    const eventId = this.store.addEvent({ sourceId: 'test', kind: 'test', state: 'UNKNOWN', message: msg.title, stateChanged: new Date().toISOString() });
    await deliver(this.store, this.push, eventId, msg, t0);
    const ev = this.store.recentEvents(1)[0];
    return { result: ev?.push_result ?? 'unknown', ms: ev?.detect_to_push_ms ?? undefined };
  }
}

/** Sends a push (unless in shadow mode) and records timing on the event. */
export async function deliver(store: Store, push: PushHub, eventId: number, message: PushMessage, detectT0: number): Promise<void> {
  const pushRequested = new Date().toISOString();
  if (!push.active) {
    store.completeEventPush(eventId, { pushRequested, result: 'shadow: no push sent' });
    return;
  }
  const { outcomes, firstAcceptedMs } = await push.send(message);
  const done = performance.now();
  const result = outcomes.map((o) => `${o.channel}:${o.accepted ? 'ok' : (o.error ?? o.status)}`).join(', ');
  store.completeEventPush(eventId, {
    pushRequested,
    pushAccepted: firstAcceptedMs !== undefined ? new Date().toISOString() : undefined,
    result,
    detectToPushMs: firstAcceptedMs !== undefined ? done - detectT0 : undefined,
  });
  if (firstAcceptedMs === undefined) console.error(`push failed for event ${eventId}: ${result}`);
}

/** One timer per source; never two requests to the same source at once. */
export class Scheduler {
  private running = false;
  private readonly timers = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly monitor: Monitor,
    private readonly sources: SourceConfig[],
  ) {}

  start(): void {
    this.running = true;
    this.sources.filter((s) => s.enabled).forEach((s, i) => this.schedule(s, 2 + i * 7));
  }

  stop(): void {
    this.running = false;
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private schedule(source: SourceConfig, delaySec: number): void {
    if (!this.running) return;
    const t = setTimeout(async () => {
      let next = source.intervalSec;
      try {
        next = (await this.monitor.check(source)).nextDelaySec;
      } catch (err) {
        console.error(`unexpected error in ${source.id}:`, (err as Error).message);
        next = Math.min(source.intervalSec * 4, MAX_BACKOFF_SEC);
      }
      this.schedule(source, jitter(next));
    }, delaySec * 1000);
    this.timers.set(source.id, t);
  }
}
