/**
 * Timing comparison: own detection vs. the relay channel.
 * Pairs each own alert with the nearest relay alert of the same merchant inside a window.
 * A positive difference means the channel was earlier.
 * Limits: merchant-level, not SKU-level; channel timestamps have 1 s resolution.
 */
export interface TimedAlert {
  merchant: string;
  atMs: number;
  origin: 'own' | 'relay';
}

export interface MerchantComparison {
  merchant: string;
  pairs: number;
  won: number;
  lost: number;
  tie: number;
  medianDiffSec: number | null;
  p95AbsDiffSec: number | null;
  ownOnly: number;
  relayOnly: number;
}

function pct(values: number[], p: number): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]!;
}

export function compareAlerts(alerts: TimedAlert[], windowSec = 300, tieSec = 1): MerchantComparison[] {
  const merchants = [...new Set(alerts.map((a) => a.merchant))].sort();
  return merchants.map((merchant) => {
    const own = alerts.filter((a) => a.merchant === merchant && a.origin === 'own').sort((a, b) => a.atMs - b.atMs);
    const relay = alerts.filter((a) => a.merchant === merchant && a.origin === 'relay').sort((a, b) => a.atMs - b.atMs);
    const used = new Set<number>();
    const diffs: number[] = [];
    let ownOnly = 0;
    for (const o of own) {
      let best = -1;
      let bestAbs = Infinity;
      relay.forEach((r, idx) => {
        if (used.has(idx)) return;
        const d = Math.abs(o.atMs - r.atMs);
        if (d < bestAbs) {
          bestAbs = d;
          best = idx;
        }
      });
      if (best >= 0 && bestAbs <= windowSec * 1000) {
        used.add(best);
        diffs.push((o.atMs - relay[best]!.atMs) / 1000);
      } else ownOnly++;
    }
    const won = diffs.filter((d) => d < -tieSec).length;
    const lost = diffs.filter((d) => d > tieSec).length;
    return {
      merchant,
      pairs: diffs.length,
      won,
      lost,
      tie: diffs.length - won - lost,
      medianDiffSec: pct(diffs, 50),
      p95AbsDiffSec: pct(diffs.map(Math.abs), 95),
      ownOnly,
      relayOnly: relay.length - used.size,
    };
  });
}

/** Merchant from a relay event message "#622 Shop Name | 599,99 € …". */
export function relayMerchant(message: string): string | undefined {
  return message.match(/^#\d+\s+(.+?)\s+\|/)?.[1];
}
