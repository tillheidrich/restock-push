import { existsSync, readFileSync } from 'node:fs';
import type { TelegramClient } from 'telegram';
import type { AppConfig } from './config.js';
import { parsePostText, pickShortLink, type ChannelPost, type Relay } from './relay.js';

/** The Telegram client is an optional dependency and only loaded when the live path is configured. */
async function loadTelegram() {
  const [{ TelegramClient: Client }, { StringSession }, { NewMessage }] = await Promise.all([
    import('telegram'),
    import('telegram/sessions/index.js'),
    import('telegram/events/index.js'),
  ]);
  return { Client, StringSession, NewMessage };
}

/** Minimal view of a Telegram message, enough for tests without a real connection. */
export interface LiveMessage {
  id: number;
  date: number;
  message?: string;
  replyMarkup?: unknown;
  /** Text links (MessageEntityTextUrl): channels often put the shortlink here. */
  entities?: unknown[];
  peerId?: { channelId?: { toString(): string } };
}

/** Is the message from the expected channel? Compared by numeric channel ID. */
export function isFromChannel(msg: LiveMessage, channelId: string): boolean {
  return msg.peerId?.channelId?.toString() === channelId;
}

/** Turns a Telegram message into a post. Only text, text links and URL buttons are read. */
export function postFromMessage(msg: LiveMessage, rules: AppConfig['relay']['rules']): ChannelPost | undefined {
  if (!Number.isInteger(msg.id) || msg.id <= 0 || !msg.message) return undefined;
  const candidates: (string | undefined)[] = [];
  // 1. text link entities, 2. plain links in the text, 3. URL buttons.
  for (const e of msg.entities ?? []) {
    const url = (e as { url?: unknown } | null)?.url;
    if (typeof url === 'string') candidates.push(url);
  }
  for (const m of msg.message.matchAll(/https:\/\/[^\s<>"]+/g)) candidates.push(m[0]);
  const rows = (msg.replyMarkup as { rows?: { buttons?: { url?: unknown }[] }[] } | undefined)?.rows ?? [];
  for (const row of rows) for (const b of row.buttons ?? []) if (typeof b.url === 'string') candidates.push(b.url);
  return {
    id: msg.id,
    postedAt: new Date(msg.date * 1000).toISOString(),
    shortLink: pickShortLink(candidates, rules),
    ...parsePostText(msg.message, rules),
  };
}

/**
 * Live reception through a Telegram session (MTProto). Reads only that one channel,
 * never sends anything, never marks anything as read. The session is a file (0600) in the
 * data volume and is never logged. Without a session file, polling the web preview remains.
 */
export class TelegramLive {
  private client: TelegramClient | undefined;
  private failures = 0;
  private nextAttemptAt = 0;
  private starting = false;
  private timer: NodeJS.Timeout | undefined;
  lastEventAt: string | undefined;
  lastError: string | undefined;

  constructor(
    private readonly config: AppConfig,
    private readonly relay: Relay,
    private readonly log: (m: string) => void = (m) => console.log(`${new Date().toISOString()} ${m}`),
  ) {}

  get connected(): boolean {
    return this.relay.liveConnected;
  }

  get configured(): boolean {
    return Boolean(this.config.telegram);
  }

  /** Checks every minute: session present → connect; connection lost → polling speeds up again. */
  start(): void {
    if (!this.config.telegram) return;
    const tick = async () => {
      this.relay.liveConnected = Boolean(this.client?.connected);
      // Auto-reconnect gave up: drop the client so a fresh connection is tried (with backoff).
      if (this.client && !this.client.connected && !this.starting) {
        const dead = this.client;
        this.client = undefined;
        this.failures++;
        this.nextAttemptAt = Date.now() + Math.min(60_000 * 2 ** this.failures, 3_600_000);
        try {
          await dead.disconnect();
        } catch {
          // ignore
        }
      }
      if (!this.client && !this.starting && Date.now() >= this.nextAttemptAt && existsSync(this.config.telegram!.sessionFile)) await this.connect();
    };
    void tick();
    this.timer = setInterval(() => void tick(), 60_000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.relay.liveConnected = false;
    try {
      await this.client?.disconnect();
    } catch {
      // irrelevant on shutdown
    }
  }

  private async connect(): Promise<void> {
    const t = this.config.telegram!;
    this.starting = true;
    let client: TelegramClient | undefined;
    try {
      const { Client, StringSession, NewMessage } = await loadTelegram();
      const session = new StringSession(readFileSync(t.sessionFile, 'utf8').trim());
      client = new Client(session, t.apiId, t.apiHash, { connectionRetries: 5, autoReconnect: true, retryDelay: 2000 });
      client.setLogLevel('error' as never);
      await client.connect();
      if (!(await client.isUserAuthorized())) {
        this.lastError = 'session invalid, log in again (npm run tg-login)';
        this.log(`telegram: ${this.lastError}`);
        await client.disconnect();
        // Needs a human (tg-login); don't retry until the service restarts.
        this.nextAttemptAt = Number.MAX_SAFE_INTEGER;
        return;
      }
      const channel = (await client.getEntity(this.config.relay.channel)) as unknown as { id: { toString(): string } };
      const channelId = channel.id.toString();
      // Filter in our own code: the event builder could not resolve the channel object reliably.
      client.addEventHandler(async (event: { message?: unknown }) => {
        const message = event.message as LiveMessage | undefined;
        if (!message || !isFromChannel(message, channelId)) return;
        const t0 = performance.now();
        this.lastEventAt = new Date().toISOString();
        const post = postFromMessage(message, this.config.relay.rules);
        if (!post) return;
        const lagMs = Date.now() - message.date * 1000;
        this.log(`live #${post.id} received ${Math.round(lagMs / 100) / 10} s after the post (Telegram has 1 s resolution)`);
        try {
          await this.relay.ingest([post], t0);
        } catch (err) {
          this.log(`telegram event failed: ${(err as Error).message}`);
        }
      }, new NewMessage({}));
      this.client = client;
      this.relay.liveConnected = true;
      this.lastError = undefined;
      this.failures = 0;
      this.log(`telegram live connected: ${this.config.relay.channel}`);
    } catch (err) {
      this.lastError = (err as Error).message.slice(0, 200);
      this.log(`telegram connection failed: ${this.lastError}`);
      // Never leave a half-connected client behind, and back off (flood-wait protection for the account).
      try {
        await client?.disconnect();
      } catch {
        // ignore
      }
      this.failures++;
      const floodWait = Number((err as { seconds?: unknown }).seconds);
      const backoffMs = Number.isFinite(floodWait) && floodWait > 0 ? floodWait * 1000 : Math.min(60_000 * 2 ** this.failures, 3_600_000);
      this.nextAttemptAt = Date.now() + backoffMs;
    } finally {
      this.starting = false;
    }
  }
}
