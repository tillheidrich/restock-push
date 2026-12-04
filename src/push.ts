import type { AlertLevel } from './types.js';

export interface PushMessage {
  title: string;
  message: string;
  /** Direct https shop link, no own redirector. */
  url?: string;
  /** hint = quiet delivery (over budget, third-party signal). */
  level: AlertLevel | 'hint' | 'ops' | 'test';
  tag: string;
}

export interface PushOutcome {
  channel: string;
  accepted: boolean;
  status?: number;
  error?: string;
  ms: number;
}

export interface Notifier {
  readonly channel: string;
  send(msg: PushMessage): Promise<PushOutcome>;
}

type PostFn = (url: string, init: { headers: Record<string, string>; body: string; timeoutMs: number }) => Promise<number>;

export const defaultPost: PostFn = async (url, { headers, body, timeoutMs }) => {
  const res = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  await res.body?.cancel();
  return res.status;
};

async function timed(channel: string, fn: () => Promise<number>): Promise<PushOutcome> {
  const t0 = performance.now();
  try {
    const status = await fn();
    return { channel, accepted: status >= 200 && status < 300, status, ms: performance.now() - t0 };
  } catch (err) {
    return { channel, accepted: false, error: (err as Error).name === 'TimeoutError' ? 'timeout' : 'network', ms: performance.now() - t0 };
  }
}

/**
 * Home Assistant via a webhook trigger instead of a long-lived token: the service can fire
 * exactly one automation and nothing else in HA. The automation builds the phone notification.
 */
export class HaWebhookNotifier implements Notifier {
  readonly channel = 'home-assistant';
  constructor(
    private readonly webhookUrl: string,
    private readonly post: PostFn = defaultPost,
  ) {}
  send(msg: PushMessage): Promise<PushOutcome> {
    return timed(this.channel, () =>
      this.post(this.webhookUrl, {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: msg.title, message: msg.message, url: msg.url ?? '', level: msg.level, tag: msg.tag }),
        timeoutMs: 5000,
      }),
    );
  }
}

/** ntfy (optional, e.g. for comparison). NTFY_URL = full topic URL. */
export class NtfyNotifier implements Notifier {
  readonly channel = 'ntfy';
  private readonly base: string;
  private readonly topic: string;
  constructor(
    topicUrl: string,
    private readonly token?: string,
    private readonly post: PostFn = defaultPost,
  ) {
    const u = new URL(topicUrl);
    const parts = u.pathname.split('/').filter(Boolean);
    const topic = parts.pop();
    if (!topic) throw new Error('NTFY_URL needs a topic, e.g. https://ntfy.example.com/restock');
    // Supports ntfy under a sub-path (https://host/ntfy/topic → POST https://host/ntfy).
    this.base = parts.length ? `${u.origin}/${parts.join('/')}` : u.origin;
    this.topic = topic;
  }
  send(msg: PushMessage): Promise<PushOutcome> {
    const priority = msg.level === 'deal' ? 5 : msg.level === 'normal' || msg.level === 'test' ? 4 : 2;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return timed(this.channel, () =>
      this.post(this.base, {
        headers,
        body: JSON.stringify({
          topic: this.topic,
          title: msg.title,
          message: msg.message,
          click: msg.url,
          priority,
          tags: msg.level === 'deal' ? ['rotating_light'] : msg.level === 'ops' ? ['warning'] : ['package'],
        }),
        timeoutMs: 5000,
      }),
    );
  }
}

export class PushHub {
  constructor(
    readonly notifiers: Notifier[],
    readonly shadow: boolean,
  ) {}

  get active(): boolean {
    return !this.shadow && this.notifiers.length > 0;
  }

  /** All channels in parallel; the result counts as accepted as soon as one channel accepted. */
  async send(msg: PushMessage): Promise<{ outcomes: PushOutcome[]; firstAcceptedMs?: number }> {
    if (!this.active) return { outcomes: [] };
    const outcomes = await Promise.all(this.notifiers.map((n) => n.send(msg)));
    const accepted = outcomes.filter((o) => o.accepted).map((o) => o.ms);
    return { outcomes, firstAcceptedMs: accepted.length ? Math.min(...accepted) : undefined };
  }
}

/** Same tag per shop: when two paths report the same shop, the second push replaces the first on the phone. */
export function shopTag(merchant: string): string {
  return `shop-${merchant.toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
}

export function formatMoney(v: number | undefined, locale: string): string {
  if (v === undefined) return '?';
  return new Intl.NumberFormat(locale, { style: 'currency', currency: 'EUR' }).format(v);
}
