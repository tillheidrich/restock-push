import { loadConfig } from './config.js';
import { Store } from './db.js';
import { createSafeFetch } from './http.js';
import { jitter, Monitor, Scheduler } from './monitor.js';
import { HaWebhookNotifier, NtfyNotifier, PushHub, type Notifier } from './push.js';
import { Relay } from './relay.js';
import { createAppServer } from './server.js';
import { TelegramLive } from './telegram-live.js';

export function buildApp(env: NodeJS.ProcessEnv = process.env) {
  const config = loadConfig(env);
  const store = new Store(config.dataDir);
  const notifiers: Notifier[] = [];
  if (config.haWebhookUrl) notifiers.push(new HaWebhookNotifier(config.haWebhookUrl));
  if (config.ntfyUrl) notifiers.push(new NtfyNotifier(config.ntfyUrl, config.ntfyToken));
  const push = new PushHub(notifiers, env.SHADOW_MODE === 'true');
  const fetcher = createSafeFetch(config.allowedHosts);
  const monitor = new Monitor(config, store, push, fetcher);
  const relay = new Relay(config, store, push, fetcher);
  const live = new TelegramLive(config, relay);
  return { config, store, push, monitor, relay, live };
}

async function main(): Promise<void> {
  const { config, store, push, monitor, relay, live } = buildApp();
  const scheduler = new Scheduler(monitor, config.sources);
  const server = createAppServer(config, store, monitor, live);
  let relayTimer: NodeJS.Timeout | undefined;
  let running = true;
  const relayLoop = async () => {
    let next = config.relay.intervalSec;
    try {
      next = (await relay.poll()).nextDelaySec;
    } catch (err) {
      console.error('relay: unexpected error:', (err as Error).message);
      next = config.relay.intervalSec * 4;
    }
    if (running) relayTimer = setTimeout(relayLoop, jitter(next) * 1000);
  };

  const active = config.sources.filter((s) => s.enabled).map((s) => `${s.id}@${s.intervalSec}s`);
  console.log(
    `restock-push started. Sources: ${active.join(', ') || 'none'} | relay: ${config.relay.enabled ? `t.me/s/${config.relay.channel}@${config.relay.intervalSec}s` : 'off'} | ` +
      `telegram live: ${config.telegram ? 'configured' : 'no'} | max ${config.maxPriceEur} € / deal ${config.dealPriceEur} € | ` +
      `push: ${push.active ? push.notifiers.map((n) => n.channel).join('+') : 'shadow mode (no push)'} | halt: ${monitor.haltReason() ?? 'no'}`,
  );

  // Without a host it listens on IPv4 and IPv6 (some health checks use ::1).
  if (config.bindHost) server.listen(config.port, config.bindHost);
  else server.listen(config.port);
  scheduler.start();
  if (config.relay.enabled) {
    relayTimer = setTimeout(relayLoop, 3000);
    live.start();
  }
  const prune = setInterval(() => store.prune(), 6 * 3_600_000);

  const shutdown = (sig: string) => {
    console.log(`${sig}: shutting down`);
    scheduler.stop();
    running = false;
    if (relayTimer) clearTimeout(relayTimer);
    void live.stop();
    clearInterval(prune);
    server.close(() => {
      store.db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (r) => console.error('unhandledRejection:', r instanceof Error ? r.message : r));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error('startup failed:', (err as Error).message);
    process.exit(1);
  });
}
