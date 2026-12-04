import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { compareAlerts, relayMerchant, type TimedAlert } from './compare.js';
import type { AppConfig } from './config.js';
import { percentile, type Store } from './db.js';
import type { Monitor } from './monitor.js';
import type { TelegramLive } from './telegram-live.js';

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cache-control': 'no-store',
};

const MAX_FORM_BYTES = 4096;

export function escapeHtml(s: unknown): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/** Basic auth: any user name, password = ADMIN_TOKEN. Constant-time comparison. */
export function isAuthorized(header: string | undefined, token: string): boolean {
  if (!header?.startsWith('Basic ')) return false;
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
  const idx = decoded.indexOf(':');
  if (idx < 0) return false;
  return timingSafeEqual(digest(decoded.slice(idx + 1)), digest(token));
}

/** Rejects cross-site form posts (the browser sends Basic auth automatically, so CSRF matters). */
export function isSameOrigin(req: IncomingMessage): boolean {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': type, ...extra });
  res.end(body);
}

class PayloadTooLarge extends Error {}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_FORM_BYTES) throw new PayloadTooLarge('form too large');
    chunks.push(chunk as Buffer);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

function ms(v: number | undefined): string {
  return v === undefined ? '–' : `${Math.round(v)} ms`;
}

function renderDashboard(config: AppConfig, store: Store, monitor: Monitor, live: TelegramLive): string {
  const halt = monitor.haltReason();
  const rows = store.allSources();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const sourceIds = [...config.sources.map((s) => s.id), ...(config.relay.enabled ? [`relay-${config.relay.channel}`] : [])];
  const sourceRows = sourceIds
    .map((id) => {
      const r = byId.get(id);
      const cfg = config.sources.find((s) => s.id === id);
      const lat = store.fetchLatencies(id);
      return `<tr><td>${escapeHtml(id)}</td><td>${cfg ? (cfg.enabled ? 'on' : 'off') : 'relay'}</td><td>${escapeHtml(r?.last_state ?? '–')}</td>
<td>${escapeHtml(r?.last_success_at ?? '–')}</td><td>${escapeHtml(r?.blocked_reason ?? r?.last_error ?? '')}</td>
<td>${ms(percentile(lat, 50))} / ${ms(percentile(lat, 95))}</td>
<td>${r?.blocked_reason ? `<form method="post" action="/admin/reset"><input type="hidden" name="source" value="${escapeHtml(id)}"><button>re-enable</button></form>` : ''}</td></tr>`;
    })
    .join('\n');
  const events = store
    .recentEvents(40)
    .map(
      (e) =>
        `<tr><td>${escapeHtml(e.at)}</td><td>${escapeHtml(e.source_id)}</td><td>${escapeHtml(e.kind)}</td><td>${escapeHtml(e.level ?? '')}</td><td>${escapeHtml(e.message)}</td><td>${escapeHtml(e.push_result ?? '')}</td><td>${ms(e.detect_to_push_ms ?? undefined)}</td></tr>`,
    )
    .join('\n');
  const push = store.pushLatencies();
  const since = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const timed: TimedAlert[] = store.alertTimes(since).flatMap((a): TimedAlert[] => {
    const atMs = new Date(a.state_changed ?? a.at).getTime();
    if (a.source_id.startsWith('relay-')) {
      const merchant = relayMerchant(a.message);
      return merchant ? [{ merchant, atMs, origin: 'relay' as const }] : [];
    }
    const merchant = config.sources.find((s) => s.id === a.source_id)?.merchant;
    return merchant ? [{ merchant, atMs, origin: 'own' as const }] : [];
  });
  const comparison = compareAlerts(timed)
    .map(
      (c) =>
        `<tr><td>${escapeHtml(c.merchant)}</td><td>${c.pairs}</td><td>${c.won}/${c.tie}/${c.lost}</td><td>${c.medianDiffSec ?? '–'}</td><td>${c.p95AbsDiffSec ?? '–'}</td><td>${c.ownOnly}</td><td>${c.relayOnly}</td></tr>`,
    )
    .join('\n');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>restock-push</title>
<style>body{font:14px system-ui,sans-serif;margin:24px;max-width:1200px}table{border-collapse:collapse;width:100%;margin:8px 0 24px}td,th{border-bottom:1px solid #ddd;padding:4px 8px;text-align:left;vertical-align:top}form{display:inline}button{margin-right:8px}</style></head><body>
<h1>restock-push</h1>
<p><strong>Status:</strong> ${halt ? `halted (${escapeHtml(halt)})` : 'running'} · Telegram live: ${live.configured ? (live.connected ? 'connected' : `not connected${live.lastError ? ` (${escapeHtml(live.lastError)})` : ''}`) : 'not configured'}
 · push detect→accepted p50/p95: ${ms(percentile(push, 50))} / ${ms(percentile(push, 95))}</p>
<p><form method="post" action="/admin/stop"><button>Stop</button></form><form method="post" action="/admin/start"><button>Start</button></form>
<form method="post" action="/admin/test-push"><button>Test push</button></form><form method="post" action="/admin/purchase-confirmed"><button>Purchase confirmed (stops everything)</button></form></p>
<h2>Sources</h2><table><tr><th>id</th><th>config</th><th>state</th><th>last success</th><th>error / blocked</th><th>fetch p50/p95</th><th></th></tr>${sourceRows}</table>
<h2>Own vs. relay (7 days)</h2><p>won/tie/lost = own alert earlier/same second/later than the channel. Merchant-level only.</p>
<table><tr><th>merchant</th><th>pairs</th><th>won/tie/lost</th><th>median diff s</th><th>p95 |diff| s</th><th>own only</th><th>relay only</th></tr>${comparison}</table>
<h2>Events</h2><table><tr><th>at</th><th>source</th><th>kind</th><th>level</th><th>message</th><th>push</th><th>detect→push</th></tr>${events}</table>
</body></html>`;
}

export function createAppServer(config: AppConfig, store: Store, monitor: Monitor, live: TelegramLive): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health/ready') return send(res, 200, 'ok');
      if (!url.pathname.startsWith('/admin') || !config.adminToken) return send(res, 404, 'not found');
      if (!isAuthorized(req.headers.authorization, config.adminToken)) {
        return send(res, 401, 'authentication required', 'text/plain; charset=utf-8', { 'www-authenticate': 'Basic realm="restock-push", charset="UTF-8"' });
      }
      if (req.method === 'GET' && (url.pathname === '/admin' || url.pathname === '/admin/')) {
        return send(res, 200, renderDashboard(config, store, monitor, live), 'text/html; charset=utf-8');
      }
      if (req.method !== 'POST') return send(res, 404, 'not found');
      if (!isSameOrigin(req)) return send(res, 403, 'cross-site request rejected');
      const form = await readForm(req);
      switch (url.pathname) {
        case '/admin/stop':
          store.setFlag('stopped', 'true');
          break;
        case '/admin/start':
          store.deleteFlag('stopped');
          break;
        case '/admin/purchase-confirmed':
          store.setFlag('purchase_confirmed', new Date().toISOString());
          break;
        case '/admin/reset': {
          const id = form.get('source') ?? '';
          const known = config.sources.some((s) => s.id === id) || id === `relay-${config.relay.channel}`;
          if (!known) return send(res, 400, 'unknown source');
          store.updateSource(id, { blocked_reason: null, consecutive_errors: 0, last_error: null });
          if (id.startsWith('relay-')) store.deleteFlag(`${id}:shortlink_blocked`);
          break;
        }
        case '/admin/test-push':
          await monitor.sendTestPush();
          break;
        default:
          return send(res, 404, 'not found');
      }
      res.writeHead(303, { ...SECURITY_HEADERS, location: '/admin' });
      res.end();
    } catch (err) {
      if (err instanceof PayloadTooLarge) {
        if (!res.headersSent) send(res, 413, 'payload too large', 'text/plain; charset=utf-8', { connection: 'close' });
        req.resume();
        return;
      }
      console.error('request failed:', (err as Error).message);
      if (!res.headersSent) send(res, 500, 'internal error');
      else res.end();
    }
  });
}
