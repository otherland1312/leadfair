// Licence activation shared by the webhook, the Checkout return page and the reconcile job.
// No transaction stays open across a
// Stripe call: callers fetch the Checkout Session / subscription first, then activate in one
// transaction under the licence row lock. Cases a machine must not settle silently become a
// billing_alert (admin queue); a second paid pass for the same event is refunded by a job.
import type { Db, Tx } from "@leadfair/db";
import type { JobPayload, JobRunner } from "@leadfair/jobs";
import { JOB_CRM_BACKFILL } from "../jobs/pipeline.ts";
import { als, log } from "../obs/log.ts";
import { passValidUntil, ymd } from "./entitlements.ts";
import type { Catalogue } from "./plans.ts";
import { StripeError, type CheckoutSession, type StripeClient, type StripeSubscription } from "./stripe.ts";

export const JOB_BILLING_REFUND = "billing.refund_duplicate";
export const JOB_BILLING_RECONCILE = "billing.reconcile";
export const JOB_BILLING_RECONCILE_FANOUT = "billing.reconcile_fanout";
/** every 10 minutes */
export const RECONCILE_CRON = "*/10 * * * *";

export interface ReconcileDeps {
  db: Db;
  jobs: JobRunner;
  catalogue: Catalogue;
  stripe: StripeClient | null;
}

type AlertKind =
  | "duplicate_pass"
  | "refund_failed"
  | "amount_mismatch"
  | "customer_mismatch"
  | "session_mismatch"
  | "reconcile_failed";
export async function alert(tx: Tx, kind: AlertKind, licenceId: string | null, detail: string) {
  await tx.q(
    "insert into billing_alert (tenant_id, kind, licence_id, detail) values ($1, $2, $3, $4) on conflict do nothing",
    [tx.ctx.tenantId, kind, licenceId, detail.slice(0, 500)],
  );
  await tx.audit("billing.alert", "licence", licenceId ?? tx.ctx.tenantId, { kind, detail: detail.slice(0, 200) });
}

export const lockLicence = async (tx: Tx, id: string | undefined | null) => {
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return null;
  return (
    (
      await tx.q(
        "select l.*, e.ends_on::text as ends_on, e.time_zone as event_tz from licence l left join event e on e.tenant_id = l.tenant_id and e.id = l.event_id where l.tenant_id = $1 and l.id = $2 for update of l",
        [tx.ctx.tenantId, id],
      )
    ).rows[0] ?? null
  );
};

const periodEnd = (s: Partial<StripeSubscription> | null | undefined) => {
  const t = Number(s?.items?.data?.[0]?.current_period_end ?? s?.current_period_end ?? 0);
  return t ? new Date(t * 1000).toISOString() : null;
};

/**
 * Activate a pending licence from a completed Checkout Session (webhook object or a retrieved one).
 * Returns the outcome recorded for the webhook / reconcile result.
 */
export async function activateFromSession(
  tx: Tx,
  d: Pick<ReconcileDeps, "jobs">,
  l: any,
  obj: Partial<CheckoutSession> & Record<string, any>,
  o: { via: string; eventCreated?: number; subscription?: StripeSubscription | null },
): Promise<string> {
  const t = tx.ctx.tenantId;
  if (l.checkout_session_id && obj.id && l.checkout_session_id !== obj.id) {
    await alert(tx, "session_mismatch", l.id, `paid session ${obj.id} is not the licence's session`);
    return "session_mismatch";
  }
  // compare the price before tax and discounts (Stripe Tax adds VAT on top of amount_subtotal)
  const charged = obj.amount_subtotal ?? obj.amount_total;
  if (charged != null && (charged !== l.amount_cents || String(obj.currency).toLowerCase() !== l.currency)) {
    await tx.audit("licence.amount_mismatch", "licence", l.id, {
      expected: l.amount_cents,
      got: charged,
      currency: obj.currency,
    });
    await alert(
      tx,
      "amount_mismatch",
      l.id,
      `expected ${l.amount_cents} ${l.currency}, Stripe reports ${charged} ${obj.currency}`,
    );
    return "amount_mismatch";
  }
  if (!["paid", "no_payment_required"].includes(String(obj.payment_status))) return "awaiting_payment";
  if (l.status !== "pending") return `already_${l.status}`;
  const pi = typeof obj.payment_intent === "string" ? obj.payment_intent : null;
  const sub = typeof obj.subscription === "string" ? obj.subscription : null;
  if (l.kind === "event_pass") {
    // another pass of this event is already active -> this payment is a duplicate: refund it
    const other = (
      await tx.q(
        "select id from licence where tenant_id = $1 and event_id = $2 and kind = 'event_pass' and status in ('active', 'past_due') and id <> $3",
        [t, l.event_id, l.id],
      )
    ).rows[0];
    if (other) {
      await tx.q(
        "update licence set status = 'cancelled', stripe_payment_intent = $3, checkout_session_id = coalesce(checkout_session_id, $4), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [t, l.id, pi, obj.id ?? null],
      );
      await alert(
        tx,
        "duplicate_pass",
        l.id,
        `the event already has the active pass ${other.id}; the payment is refunded automatically`,
      );
      if (pi)
        await d.jobs.enqueue(
          tx.client,
          JOB_BILLING_REFUND,
          { tenantId: t, licenceId: l.id },
          { jobKey: `refund:${l.id}`, maxAttempts: 8 },
        );
      return "duplicate_pass";
    }
  }
  const validUntil =
    l.kind === "event_pass"
      ? passValidUntil(ymd(l.covers_ends_on) ?? l.ends_on, l.grace_days, l.time_zone ?? l.event_tz ?? "UTC")
      : // a pool is never valid without an end: the subscription's period end, else what an earlier event stored, else one month + Stripe's retry window
        (periodEnd(o.subscription) ??
        (l.valid_until ? new Date(l.valid_until).toISOString() : new Date(Date.now() + 35 * 86_400_000).toISOString()));
  const qty = o.subscription ? Number(o.subscription.items?.data?.[0]?.quantity ?? 0) || null : null;
  await tx.q(
    `update licence set status = 'active', activated_at = now(), valid_from = now(), valid_until = $3, stripe_payment_intent = $4, stripe_subscription_id = coalesce(stripe_subscription_id, $5),
       checkout_session_id = coalesce(checkout_session_id, $6), stripe_state_at = greatest(stripe_state_at, $7),
       seats = case when kind = 'seat_pool' then coalesce($8, seats) else seats end,
       device_limit = case when kind = 'device_pool' then coalesce($8, device_limit) else device_limit end,
       updated_at = now(), version = version + 1
     where tenant_id = $1 and id = $2`,
    [t, l.id, validUntil, pi, sub, obj.id ?? null, o.eventCreated ?? 0, qty],
  );
  if (pi)
    await tx.q(
      "insert into licence_payment (tenant_id, payment_intent, licence_id) values ($1, $2, $3) on conflict do nothing",
      [t, pi, l.id],
    );
  await tx.audit("licence.activated", "licence", l.id, { kind: l.kind, eventId: l.event_id, validUntil, via: o.via });
  // leads that waited for the pass go out now (CRM backfill; no-op without a CRM)
  await d.jobs.enqueue(tx.client, JOB_CRM_BACKFILL, { tenantId: t }, { jobKey: `backfill:${t}` });
  return "activated";
}

/** Retrieve the licence's Checkout Session (and subscription) and activate / cancel accordingly. */
export async function reconcileLicence(
  d: ReconcileDeps,
  tenantId: string,
  licenceId: string,
  actor = "billing-reconcile",
): Promise<{ status: string; outcome: string }> {
  const ctx = { tenantId, actor: { type: "system" as const, id: actor } };
  const row = (
    await d.db.read(tenantId, (q) =>
      q.query("select status, checkout_session_id, created_at from licence where tenant_id = $1 and id = $2", [
        tenantId,
        licenceId,
      ]),
    )
  ).rows[0];
  if (!row) return { status: "unknown", outcome: "unknown_licence" };
  if (row.status !== "pending") return { status: row.status, outcome: "not_pending" };
  if (!d.stripe) return { status: row.status, outcome: "billing_not_configured" };
  if (!row.checkout_session_id) {
    // a checkout whose session call failed never becomes payable: close it after a while
    if (Date.now() - new Date(row.created_at).getTime() > 3_600_000) {
      await d.db.command(ctx, async (tx) => {
        await tx.q(
          "update licence set status = 'cancelled', updated_at = now() where tenant_id = $1 and id = $2 and status = 'pending'",
          [tenantId, licenceId],
        );
        await tx.audit("licence.checkout_ended", "licence", licenceId, { via: "reconcile: no session" });
      });
      return { status: "cancelled", outcome: "no_session" };
    }
    return { status: "pending", outcome: "no_session_yet" };
  }
  const session = await d.stripe.getCheckoutSession(row.checkout_session_id);
  const subscription =
    typeof session.subscription === "string"
      ? await d.stripe.getSubscription(session.subscription).catch(() => null)
      : null;
  return d.db.command(ctx, async (tx) => {
    const l = await lockLicence(tx, licenceId);
    if (!l || l.status !== "pending") return { status: l?.status ?? "unknown", outcome: "not_pending" };
    if (session.status === "expired") {
      await tx.q(
        "update licence set status = 'cancelled', updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [tenantId, l.id],
      );
      await tx.audit("licence.checkout_ended", "licence", l.id, { via: "reconcile: session expired" });
      return { status: "cancelled", outcome: "expired" };
    }
    if (session.status !== "complete") return { status: "pending", outcome: "open" };
    const outcome = await activateFromSession(tx, d, l, session, { via: "reconcile", subscription });
    const now = (await tx.q("select status from licence where tenant_id = $1 and id = $2", [tenantId, l.id])).rows[0]
      .status as string;
    return { status: now, outcome };
  });
}

/** Re-check every pending licence of a tenant older than minAgeMs. */
export async function reconcileTenant(d: ReconcileDeps, tenantId: string, o: { minAgeMs?: number } = {}) {
  const ids = (
    await d.db.read(tenantId, (q) =>
      q.query(
        "select id from licence where tenant_id = $1 and status = 'pending' and created_at < now() - ($2 || ' milliseconds')::interval and created_at > now() - interval '7 days' order by created_at limit 100",
        [tenantId, String(o.minAgeMs ?? 120_000)],
      ),
    )
  ).rows.map((r) => r.id as string);
  const out = { checked: ids.length, activated: 0, cancelled: 0, failed: 0 };
  for (const id of ids) {
    try {
      const r = await reconcileLicence(d, tenantId, id);
      if (r.outcome === "activated") out.activated++;
      if (r.status === "cancelled") out.cancelled++;
    } catch (e) {
      out.failed++;
      log("warn", "licence reconcile failed", {
        licenceId: id,
        err: e instanceof StripeError ? `${e.status} ${e.code ?? ""}` : (e as Error).message,
      });
    }
  }
  return out;
}

export function registerBillingJobs(d: ReconcileDeps) {
  const sys = (tenantId: string, id: string) => ({ tenantId, actor: { type: "system" as const, id } });
  d.jobs.register(JOB_BILLING_REFUND, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const { tenantId, licenceId } = p as Required<JobPayload> & { licenceId: string };
      const l = (
        await d.db.read(tenantId, (q) =>
          q.query("select status, stripe_payment_intent from licence where tenant_id = $1 and id = $2", [
            tenantId,
            licenceId,
          ]),
        )
      ).rows[0];
      if (!l || l.status !== "cancelled" || !l.stripe_payment_intent) return;
      try {
        if (!d.stripe) throw new Error("billing is not configured");
        const r = await d.stripe.createRefund({ paymentIntent: l.stripe_payment_intent, licenceId, tenantId });
        await d.db.command(sys(tenantId, JOB_BILLING_REFUND), async (tx) => {
          await tx.q(
            "update licence set status = 'refunded', updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2 and status = 'cancelled'",
            [tenantId, licenceId],
          );
          await tx.q(
            "update billing_alert set detail = left(detail || ' (refunded ' || $3 || ')', 500) where tenant_id = $1 and licence_id = $2 and kind = 'duplicate_pass' and resolved_at is null",
            [tenantId, licenceId, r.id],
          );
          await tx.audit("licence.duplicate_refunded", "licence", licenceId, { refund: r.id });
        });
      } catch (e) {
        if (!ctx.lastAttempt)
          throw new Error(
            e instanceof StripeError ? `refund failed: Stripe ${e.status} ${e.code ?? ""}` : "refund failed",
          );
        await d.db.command(sys(tenantId, JOB_BILLING_REFUND), (tx) =>
          alert(
            tx,
            "refund_failed",
            licenceId,
            `the automatic refund failed; refund the payment in Stripe by hand (${e instanceof StripeError ? e.status : "error"})`,
          ),
        );
      }
    }),
  );
  d.jobs.register(JOB_BILLING_RECONCILE, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const r = await reconcileTenant(d, p.tenantId);
      if (r.checked) log("info", "licence reconcile", { ...r });
    }),
  );
  d.jobs.register(JOB_BILLING_RECONCILE_FANOUT, async () => {
    if (!d.stripe) return;
    const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
    const slot = Math.floor(Date.now() / 600_000);
    for (const tenantId of ids) {
      const pending = (
        await d.db.read(tenantId, (q) =>
          q.query("select 1 from licence where tenant_id = $1 and status = 'pending' limit 1", [tenantId]),
        )
      ).rowCount;
      if (pending)
        await d.db.command(sys(tenantId, JOB_BILLING_RECONCILE_FANOUT), (tx) =>
          d.jobs.enqueue(
            tx.client,
            JOB_BILLING_RECONCILE,
            { tenantId },
            { jobKey: `reconcile:${tenantId}:${slot}`, maxAttempts: 2 },
          ),
        );
    }
  });
  d.jobs.schedule?.(JOB_BILLING_RECONCILE_FANOUT, RECONCILE_CRON);
}
