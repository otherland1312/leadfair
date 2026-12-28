// Usage view (SPEC-22 `GET /v1/usage?meter&period`): rollups over the append-only ledger. The
// rollup is a pure function so its property (sums equal the ledger) is unit-tested.
import type { Queryable } from "@leadfair/db";

export interface LedgerRow {
  meter: string;
  quantity: number;
  eventId: string | null;
  occurredAt: string;
}

export interface Rollup {
  /** meter -> total */
  totals: Record<string, number>;
  /** meter -> event id ("none" for tenant-wide) -> total */
  byEvent: Record<string, Record<string, number>>;
  /** meter -> YYYY-MM-DD (UTC) -> total */
  byDay: Record<string, Record<string, number>>;
}

export function rollup(rows: readonly LedgerRow[]): Rollup {
  const out: Rollup = { totals: {}, byEvent: {}, byDay: {} };
  for (const r of rows) {
    const day = new Date(r.occurredAt).toISOString().slice(0, 10);
    const ev = r.eventId ?? "none";
    out.totals[r.meter] = (out.totals[r.meter] ?? 0) + r.quantity;
    (out.byEvent[r.meter] ??= {})[ev] = (out.byEvent[r.meter]![ev] ?? 0) + r.quantity;
    (out.byDay[r.meter] ??= {})[day] = (out.byDay[r.meter]![day] ?? 0) + r.quantity;
  }
  return out;
}

/** Concurrent-device meter (SPEC-22): max distinct active devices per event-day. */
export function devicePeaks(
  rows: readonly { eventId: string; day: string; deviceId: string }[],
): Record<string, { peak: number; day: string | null }> {
  const per = new Map<string, Map<string, Set<string>>>();
  for (const r of rows) {
    const days = per.get(r.eventId) ?? new Map<string, Set<string>>();
    per.set(r.eventId, days);
    const set = days.get(r.day) ?? new Set<string>();
    days.set(r.day, set);
    set.add(r.deviceId);
  }
  const out: Record<string, { peak: number; day: string | null }> = {};
  for (const [ev, days] of per) {
    let peak = 0;
    let at: string | null = null;
    for (const [day, set] of days)
      if (set.size > peak || (set.size === peak && at !== null && day < at)) [peak, at] = [set.size, day];
    out[ev] = { peak, day: at };
  }
  return out;
}

export async function usageReport(q: Queryable, tenantId: string, from: Date, to: Date) {
  const ledger = await q.query(
    "select meter, quantity, event_id, occurred_at from usage_event where tenant_id = $1 and occurred_at >= $2 and occurred_at < $3 order by id",
    [tenantId, from, to],
  );
  const devices = await q.query(
    "select event_id, day::text as day, device_id from device_activity where tenant_id = $1 and day >= $2::date and day < $3::date",
    [tenantId, from, to],
  );
  const rows = ledger.rows.map((r) => ({
    meter: r.meter as string,
    quantity: Number(r.quantity),
    eventId: r.event_id as string | null,
    occurredAt: new Date(r.occurred_at).toISOString(),
  }));
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    ...rollup(rows),
    devicePeaks: devicePeaks(devices.rows.map((r) => ({ eventId: r.event_id, day: r.day, deviceId: r.device_id }))),
    ledgerRows: rows.length,
  };
}
