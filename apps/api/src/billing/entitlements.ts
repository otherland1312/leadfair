// @relation(REQ-F-092, scope=file)
// Entitlements (SPEC-22, ADR-017). Evaluated locally from the tenant's licences and the catalogue.
// Offline-tolerant and never data-losing:
//   - capture is never refused for a missing or expired pass; every lead is stored and exportable
//   - the CRM push of an event without an active pass waits (lead_sync.reason) after the trial
//     allowance (Catalogue.trialCrmLeads, so the setup wizard's test lead works before payment);
//     buying the pass runs the CRM backfill
//   - staff slots and concurrent devices of an event pass are soft limits: overage is shown to the
//     admin, never enforced against capture
//   - a seat pool: every user login that captures needs a seat for a new capture session
//     (sync token); a capture without a seat is stored and flagged as overage, and the pool never
//     pushes it. Device keys hold no seat.
//   - a pass covers the event days it was bought for (in the event's time zone,
//     plus leadInDays before), judged by the lead's capture time; uploads are accepted until the end
//     of the grace period. A covered lead is pushed whenever it gets there; nothing waits forever
//     because the pass ended meanwhile.
//   - the trial allowance is per tenant (lifetime or per month), not per event.
import type { Db, Queryable, Tx } from "@leadfair/db";
import type { Catalogue } from "./plans.ts";

export const ACTIVE = ["active", "past_due"] as const;

export interface LicenceRow {
  id: string;
  kind: "event_pass" | "seat_pool" | "device_pool";
  planKey: string;
  status: string;
  eventId: string | null;
  staffLimit: number | null;
  deviceLimit: number | null;
  seats: number | null;
  graceDays: number;
  validFrom: string | null;
  validUntil: string | null;
  amountCents: number;
  currency: string;
  checkoutSessionId: string | null;
  createdAt: string;
  activatedAt: string | null;
  coversStartsOn: string | null;
  coversEndsOn: string | null;
  timeZone: string | null;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
/** a `date` column: node-pg returns a Date at LOCAL midnight, so read its local calendar fields */
export const ymd = (d: unknown): string | null => {
  if (!d) return null;
  if (d instanceof Date)
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return String(d).slice(0, 10);
};
export const toLicence = (r: any): LicenceRow => ({
  id: r.id,
  kind: r.kind,
  planKey: r.plan_key,
  status: r.status,
  eventId: r.event_id,
  staffLimit: r.staff_limit,
  deviceLimit: r.device_limit,
  seats: r.seats,
  graceDays: r.grace_days,
  validFrom: iso(r.valid_from),
  validUntil: iso(r.valid_until),
  amountCents: r.amount_cents,
  currency: r.currency,
  checkoutSessionId: r.checkout_session_id,
  createdAt: iso(r.created_at)!,
  activatedAt: iso(r.activated_at),
  coversStartsOn: ymd(r.covers_starts_on),
  coversEndsOn: ymd(r.covers_ends_on),
  timeZone: r.time_zone ?? null,
});

/** licence statuses whose purchase still covers what was captured while it ran (not refunded / disputed / never paid) */
export const PAID = ["active", "past_due", "expired"] as const;

export async function listLicences(q: Queryable, tenantId: string): Promise<LicenceRow[]> {
  const r = await q.query("select * from licence where tenant_id = $1 order by created_at desc limit 500", [tenantId]);
  return r.rows.map(toLicence);
}

/** usable now: active (or past_due inside Stripe's retry window) and not past valid_until */
export const usable = (l: Pick<LicenceRow, "status" | "validUntil">, now = Date.now()) =>
  (ACTIVE as readonly string[]).includes(l.status) && (!l.validUntil || Date.parse(l.validUntil) > now);

export interface EventEntitlement {
  eventId: string;
  licensed: boolean;
  via: "event_pass" | "seat_pool" | "trial" | null;
  licenceId: string | null;
  validUntil: string | null;
  staffLimit: number | null;
  deviceLimit: number | null;
  /** tenant-wide, per trialPeriod */
  trialLeft: number;
  /** distinct people who captured for this event, and the peak of distinct devices per event-day */
  staffUsed: number;
  devicePeak: number;
  overage: { staff: number; devices: number; seats: number };
}

const monthStart = (now: number) => {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString();
};
/** trial pushes used in the current trial period (tenant-wide) */
async function trialUsed(q: Queryable, tenantId: string, cat: Catalogue, now = Date.now()): Promise<number> {
  const since = cat.trialPeriod === "month" ? monthStart(now) : "-infinity";
  return (
    await q.query(
      "select count(*)::int as n from usage_event where tenant_id = $1 and meter = 'crm.trial' and occurred_at >= $2::timestamptz",
      [tenantId, since],
    )
  ).rows[0].n as number;
}

export async function eventEntitlement(
  q: Queryable,
  tenantId: string,
  eventId: string,
  cat: Catalogue,
  now = Date.now(),
): Promise<EventEntitlement> {
  const lic = (
    await q.query(
      "select * from licence where tenant_id = $1 and status = any($2) and (event_id = $3 or kind in ('seat_pool', 'device_pool'))",
      [tenantId, ACTIVE, eventId],
    )
  ).rows
    .map(toLicence)
    .filter((l) => usable(l, now));
  const pass = lic.find((l) => l.kind === "event_pass" && l.eventId === eventId);
  const pool = lic.find((l) => l.kind === "seat_pool");
  const st = (
    await q.query(
      `select (select count(distinct captured_by_principal)::int from lead where tenant_id = $1 and event_id = $2 and erased_at is null) as staff,
              (select count(*)::int from lead where tenant_id = $1 and event_id = $2 and erased_at is null and seat_overage) as seatless,
              (select coalesce(max(n), 0)::int from (select count(*) as n from device_activity where tenant_id = $1 and event_id = $2 group by day) d) as devices`,
      [tenantId, eventId],
    )
  ).rows[0];
  const trialLeft = Math.max(0, cat.trialCrmLeads - (await trialUsed(q, tenantId, cat, now)));
  const via = pass ? "event_pass" : pool ? "seat_pool" : trialLeft > 0 ? "trial" : null;
  const staffLimit = pass?.staffLimit ?? null;
  const deviceLimit = pass?.deviceLimit ?? null;
  return {
    eventId,
    licensed: via !== null,
    via,
    licenceId: pass?.id ?? pool?.id ?? null,
    validUntil: pass?.validUntil ?? pool?.validUntil ?? null,
    staffLimit,
    deviceLimit,
    trialLeft,
    staffUsed: st.staff,
    devicePeak: st.devices,
    overage: {
      staff: staffLimit ? Math.max(0, st.staff - staffLimit) : 0,
      devices: deviceLimit ? Math.max(0, st.devices - deviceLimit) : 0,
      seats: st.seatless,
    },
  };
}

/** the device pool is tenant-wide, so its peak is the tenant-wide maximum of devices per day. */
export async function devicePoolUsage(q: Queryable, tenantId: string, now = Date.now()) {
  const pools = (
    await q.query("select * from licence where tenant_id = $1 and kind = 'device_pool' and status = any($2)", [
      tenantId,
      ACTIVE,
    ])
  ).rows
    .map(toLicence)
    .filter((l) => usable(l, now));
  const limit = pools.reduce((a, l) => a + (l.deviceLimit ?? 0), 0);
  const r = (
    await q.query(
      "select day::text as day, count(distinct device_id)::int as n from device_activity where tenant_id = $1 and day >= (now() - interval '62 days')::date group by day order by n desc, day desc limit 1",
      [tenantId],
    )
  ).rows[0];
  const peak = r?.n ?? 0;
  return { limit: limit || null, peak, peakDay: r?.day ?? null, overage: limit ? Math.max(0, peak - limit) : 0 };
}

const REASON_DEFAULT = "waiting for an event pass (the trial allowance is used up)";
const REASON_OUTSIDE = "waiting for an event pass: this lead is outside the paid event days";
const REASON_SEAT = "waiting for a seat: captured without a seat (seat pool overage)";

/**
 * CRM push gate for the job runner (JobDeps.licence), judged per lead:
 *   1. an event pass of the lead's event whose paid days contain the capture time, and the lead was
 *      uploaded before the pass's end (event end + grace)
 *   2. a seat pool seat the capturer held when the lead was first stored
 *   3. one slot of the tenant's trial allowance (usage_event crm.trial, once per lead) under an
 *      advisory lock per tenant, so the allowance is exact with parallel workers
 */
export function crmLicenceGate(cat: Catalogue) {
  return async (
    db: Db,
    tenantId: string,
    eventId: string,
    leadId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const v = await db.read(tenantId, async (q) => {
      const lead = (
        await q.query(
          "select captured_at, created_at, seat_licence_id, seat_overage from lead where tenant_id = $1 and id = $2",
          [tenantId, leadId],
        )
      ).rows[0];
      if (!lead) return { ok: false as const, reason: REASON_DEFAULT };
      const passes = (
        await q.query(
          `select l.*, (l.covers_starts_on::timestamp at time zone coalesce(l.time_zone, 'UTC')) as cover_from,
                  ((l.covers_ends_on + 1)::timestamp at time zone coalesce(l.time_zone, 'UTC')) as cover_to
           from licence l where l.tenant_id = $1 and l.kind = 'event_pass' and l.event_id = $2 and l.status = any($3) and l.activated_at is not null`,
          [tenantId, eventId, PAID],
        )
      ).rows;
      const at = new Date(lead.captured_at).getTime();
      const seen = new Date(lead.created_at).getTime();
      let outside = false;
      for (const p of passes) {
        if (!p.cover_from || !p.cover_to) continue;
        const lead_in =
          (cat.plans[p.plan_key]?.kind === "event_pass"
            ? (cat.plans[p.plan_key] as { leadInDays: number }).leadInDays
            : 1) * 86_400_000;
        const inDays = at >= new Date(p.cover_from).getTime() - lead_in && at < new Date(p.cover_to).getTime();
        const inTime = !p.valid_until || seen <= new Date(p.valid_until).getTime();
        if (inDays && inTime) return { ok: true as const };
        outside = true;
      }
      if (lead.seat_licence_id) {
        const pool = (
          await q.query(
            "select 1 from licence where tenant_id = $1 and id = $2 and kind = 'seat_pool' and status = any($3) and activated_at is not null",
            [tenantId, lead.seat_licence_id, PAID],
          )
        ).rowCount;
        if (pool) return { ok: true as const };
      }
      return {
        ok: false as const,
        reason: lead.seat_overage ? REASON_SEAT : outside ? REASON_OUTSIDE : REASON_DEFAULT,
      };
    });
    if (v.ok) return v;
    if (cat.trialCrmLeads <= 0) return v;
    return db.command({ tenantId, actor: { type: "system", id: "licence-gate" } }, async (tx) => {
      await tx.q("select pg_advisory_xact_lock(hashtextextended($1, 4404))", [`${tenantId}:trial`]);
      if (
        (
          await tx.q("select 1 from usage_event where tenant_id = $1 and meter = 'crm.trial' and source_id = $2", [
            tenantId,
            leadId,
          ])
        ).rowCount
      )
        return { ok: true as const };
      if ((await trialUsed(tx.client, tenantId, cat)) >= cat.trialCrmLeads) return v;
      await tx.q("insert into usage_event (tenant_id, meter, event_id, source_id) values ($1, 'crm.trial', $2, $3)", [
        tenantId,
        eventId,
        leadId,
      ]);
      return { ok: true as const };
    });
  };
}

// @relation(REQ-F-092, scope=range_start)
/**
 * Seat pool check for a capture login (every user role that captures). No usable
 * seat pool: not required. A user without a seat takes a free one (first come), unless an admin
 * removed this user's seat (seat_block): then only an explicit assignment gives it back.
 */
export async function claimSeat(
  tx: Tx,
  userId: string,
): Promise<{ required: boolean; held: boolean; licenceId?: string }> {
  const t = tx.ctx.tenantId;
  const pools = (
    await tx.q(
      "select * from licence where tenant_id = $1 and kind = 'seat_pool' and status = any($2) order by created_at for update",
      [t, ACTIVE],
    )
  ).rows
    .map(toLicence)
    .filter((l) => usable(l));
  if (!pools.length) return { required: false, held: true };
  const mine = (
    await tx.q(
      "select licence_id from seat_assignment where tenant_id = $1 and user_id = $2 and licence_id = any($3)",
      [t, userId, pools.map((p) => p.id)],
    )
  ).rows[0];
  if (mine) return { required: true, held: true, licenceId: mine.licence_id };
  const blocked = new Set(
    (await tx.q("select licence_id from seat_block where tenant_id = $1 and user_id = $2", [t, userId])).rows.map(
      (r) => r.licence_id as string,
    ),
  );
  for (const p of pools) {
    if (blocked.has(p.id)) continue;
    const used = (
      await tx.q("select count(*)::int as n from seat_assignment where tenant_id = $1 and licence_id = $2", [t, p.id])
    ).rows[0].n as number;
    if (used < (p.seats ?? 0)) {
      await tx.q(
        "insert into seat_assignment (tenant_id, licence_id, user_id, assigned_by) values ($1, $2, $3, 'auto')",
        [t, p.id, userId],
      );
      await tx.audit("seat.assigned", "licence", p.id, { userId, by: "auto" });
      return { required: true, held: true, licenceId: p.id };
    }
  }
  return { required: true, held: false };
}
// @relation(REQ-F-092, scope=range_end)

/** UTC instant of 00:00 local time on `date` (YYYY-MM-DD) in time zone `tz`. */
export function zonedMidnight(date: string, tz: string): Date {
  const [y, m, d] = date.split("-").map(Number) as [number, number, number];
  const guess = Date.UTC(y, m - 1, d);
  const offset = (t: number) => {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(new Date(t))
        .map((p) => [p.type, p.value]),
    );
    return (
      Date.UTC(
        Number(parts.year),
        Number(parts.month) - 1,
        Number(parts.day),
        Number(parts.hour),
        Number(parts.minute),
        Number(parts.second),
      ) - t
    );
  };
  let t = guess - offset(guess);
  t = guess - offset(t);
  return new Date(t);
}

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000) + 1;

// @relation(REQ-F-091, scope=range_start)
/** valid_until of an event pass: end of the event's last day in its time zone + grace days. */
export function passValidUntil(endsOn: string, graceDays: number, tz = "UTC"): string {
  return new Date(zonedMidnight(addDays(endsOn, graceDays + 1), tz).getTime() - 1).toISOString();
}
// @relation(REQ-F-091, scope=range_end)

/** true when a valid IANA time zone */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$|^UTC$/.test(tz);
  } catch {
    return false;
  }
}
