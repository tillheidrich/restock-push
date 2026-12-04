import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { StockState, Timing } from './types.js';

export interface SourceRow {
  id: string;
  last_state: StockState;
  last_alert_key: string | null;
  blocked_reason: string | null;
  consecutive_errors: number;
  last_success_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface EventRow {
  id: number;
  at: string;
  source_id: string;
  kind: string;
  state: string;
  price_eur: number | null;
  level: string | null;
  message: string;
  push_result: string | null;
  detect_to_push_ms: number | null;
}

const SOURCE_FIELDS = new Set(['last_state', 'last_alert_key', 'blocked_reason', 'consecutive_errors', 'last_success_at', 'last_error']);

export class Store {
  readonly db: DatabaseSync;

  constructor(dataDir: string | ':memory:') {
    if (dataDir === ':memory:') {
      this.db = new DatabaseSync(':memory:');
    } else {
      mkdirSync(dataDir, { recursive: true });
      this.db = new DatabaseSync(join(dataDir, 'restock.sqlite'));
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        last_state TEXT NOT NULL DEFAULT 'UNKNOWN',
        last_alert_key TEXT,
        blocked_reason TEXT,
        consecutive_errors INTEGER NOT NULL DEFAULT 0,
        last_success_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS observations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL,
        state TEXT NOT NULL,
        http_status INTEGER,
        price_eur REAL,
        detail TEXT,
        request_start TEXT NOT NULL,
        response_received TEXT,
        parsed TEXT,
        fetch_ms REAL,
        parse_ms REAL
      );
      CREATE INDEX IF NOT EXISTS obs_src_time ON observations(source_id, request_start);
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        source_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        state TEXT NOT NULL,
        price_eur REAL,
        level TEXT,
        message TEXT NOT NULL,
        state_changed TEXT,
        push_requested TEXT,
        push_accepted TEXT,
        push_result TEXT,
        detect_to_push_ms REAL
      );
      CREATE TABLE IF NOT EXISTS flags (key TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
    `);
  }

  getSource(id: string): SourceRow {
    const row = this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as SourceRow | undefined;
    if (row) return row;
    this.db.prepare('INSERT INTO sources (id, updated_at) VALUES (?, ?)').run(id, new Date().toISOString());
    return this.getSource(id);
  }

  updateSource(id: string, patch: Partial<Omit<SourceRow, 'id' | 'updated_at'>>): void {
    const keys = Object.keys(patch) as (keyof typeof patch)[];
    if (keys.length === 0) return;
    // Column names come from a fixed allowlist, values are always bound parameters.
    for (const k of keys) if (!SOURCE_FIELDS.has(k)) throw new Error(`unknown field ${k}`);
    const sets = keys.map((k) => `${k} = ?`).join(', ');
    const values = keys.map((k) => (patch[k] ?? null) as string | number | null);
    this.db.prepare(`UPDATE sources SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, new Date().toISOString(), id);
  }

  addObservation(o: {
    sourceId: string;
    state: string;
    httpStatus?: number;
    priceEur?: number;
    detail: string;
    timing: Timing;
  }): void {
    this.db
      .prepare(
        `INSERT INTO observations (source_id, state, http_status, price_eur, detail, request_start, response_received, parsed, fetch_ms, parse_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        o.sourceId,
        o.state,
        o.httpStatus ?? null,
        o.priceEur ?? null,
        o.detail.slice(0, 500),
        o.timing.requestStart,
        o.timing.responseReceived,
        o.timing.parsed,
        o.timing.fetchMs,
        o.timing.parseMs,
      );
  }

  addEvent(e: { sourceId: string; kind: string; state: string; priceEur?: number; level?: string; message: string; stateChanged?: string }): number {
    const r = this.db
      .prepare('INSERT INTO events (at, source_id, kind, state, price_eur, level, message, state_changed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(new Date().toISOString(), e.sourceId, e.kind, e.state, e.priceEur ?? null, e.level ?? null, e.message.slice(0, 1000), e.stateChanged ?? null);
    return Number(r.lastInsertRowid);
  }

  completeEventPush(id: number, t: { pushRequested: string; pushAccepted?: string; result: string; detectToPushMs?: number }): void {
    this.db
      .prepare('UPDATE events SET push_requested = ?, push_accepted = ?, push_result = ?, detect_to_push_ms = ? WHERE id = ?')
      .run(t.pushRequested, t.pushAccepted ?? null, t.result.slice(0, 300), t.detectToPushMs ?? null, id);
  }

  recentEvents(limit = 50): EventRow[] {
    return this.db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(limit) as unknown as EventRow[];
  }

  /** Alerts with detection time, for the own-vs-relay timing comparison. */
  alertTimes(sinceIso: string): { source_id: string; message: string; at: string; state_changed: string | null }[] {
    return this.db
      .prepare("SELECT source_id, message, at, state_changed FROM events WHERE kind = 'alert' AND at >= ? ORDER BY id")
      .all(sinceIso) as unknown as { source_id: string; message: string; at: string; state_changed: string | null }[];
  }

  allSources(): SourceRow[] {
    return this.db.prepare('SELECT * FROM sources ORDER BY id').all() as unknown as SourceRow[];
  }

  pushLatencies(): number[] {
    return (
      this.db
        .prepare("SELECT detect_to_push_ms AS v FROM events WHERE detect_to_push_ms IS NOT NULL AND kind IN ('alert','test') ORDER BY id DESC LIMIT 500")
        .all() as { v: number }[]
    ).map((r) => r.v);
  }

  fetchLatencies(sourceId: string): number[] {
    return (
      this.db.prepare('SELECT fetch_ms AS v FROM observations WHERE source_id = ? AND fetch_ms IS NOT NULL ORDER BY id DESC LIMIT 500').all(sourceId) as {
        v: number;
      }[]
    ).map((r) => r.v);
  }

  getFlag(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM flags WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setFlag(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO flags (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at')
      .run(key, value, new Date().toISOString());
  }

  deleteFlag(key: string): void {
    this.db.prepare('DELETE FROM flags WHERE key = ?').run(key);
  }

  /** Housekeeping: observations after 14 days, events after 90 days, relay dedupe flags after 1 day. */
  prune(now = new Date()): void {
    const d1 = now.getTime() - 86_400_000;
    const d14 = new Date(now.getTime() - 14 * 86_400_000).toISOString();
    const d90 = new Date(now.getTime() - 90 * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM observations WHERE request_start < ?').run(d14);
    this.db.prepare('DELETE FROM events WHERE at < ?').run(d90);
    this.db.prepare("DELETE FROM flags WHERE key LIKE '%:dup:%' AND CAST(value AS INTEGER) < ?").run(d1);
  }
}

export function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const s = [...values].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}
