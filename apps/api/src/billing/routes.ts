// @relation(REQ-F-091, REQ-F-092, scope=file)
// Billing API (SPEC-22): catalogue, entitlements, Stripe Checkout (test mode), the
// signature-verified idempotent webhook, invoices, the customer portal link, seats, usage.
import { z } from "zod";
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { can, visibleEvents } from "@leadfair/policy";
import { log } from "../obs/log.ts";
import { fail, uuidParam, UUID, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import {
  claimSeat,
  daysBetween,
  devicePoolUsage,
  eventEntitlement,
  listLicences,
  passValidUntil,
  toLicence,
  usable,
} from "./entitlements.ts";
import { activateFromSession, alert, lockLicence, reconcileLicence } from "./reconcile.ts";
import { priceOf, publicCatalogue, type Catalogue } from "./plans.ts";
import {
  routingOf,
  StripeError,
  verifyWebhook,
  type StripeClient,
  type StripeEvent,
  type StripeInvoice,
  type StripeSubscription,
} from "./stripe.ts";
import { usageReport } from "./usage.ts";

export interface BillingDeps {
  db: Db;
  jobs: JobRunner;
  catalogue: Catalogue;
  /** null: billing not configured (checkout/portal answer 503; entitlements still work) */
  stripe: StripeClient | null;
  webhookSecret: string | null;
  /** public console URL for Checkout success/cancel and portal return (no trailing slash) */
  consoleUrl: string;
}

const system = (tenantId: string, id: string) => ({ tenantId, actor: { type: "system" as const, id } });

/** roles that capture leads (and so trigger CRM sync): each login needs a seat under a seat pool */
// experts capture too, licensed like booth staff
export const CAPTURING_ROLES = new Set(["owner", "admin", "event_manager", "booth_staff", "expert"]);

export function registerSeatGate(app: App, d: BillingDeps, h: RouteHelpers) {
  // @relation(REQ-F-092, scope=range_start)
  // A capturing user login without a seat of an active seat pool gets no new capture
  // session. Registered before the sync routes; uploads (POST /api/sync/mutations) are never gated.
  app.use("/api/sync/token", async (c, next) => {
    const p = c.get("principal");
    if (p && p.kind === "user" && CAPTURING_ROLES.has(p.role)) {
      const seat = await d.db.command(h.ctxOf(c, p), (tx) => claimSeat(tx, p.actor.id));
      if (!seat.held)
        return c.json(
          { error: "no_seat", message: "All seats of this workspace are in use. Ask an admin to move a seat to you." },
          402,
        );
    }
    await next();
  });
  // @relation(REQ-F-092, scope=range_end)
  // A web capture by a user takes a free seat like the app login does. It is never refused
  // (ADR-017); without a seat the lead is stored and flagged as overage (lead_seat trigger, 0401).
  app.use("/api/leads/:id", async (c, next) => {
    const p = c.get("principal");
    if (c.req.method === "PUT" && p && p.kind === "user" && CAPTURING_ROLES.has(p.role)) {
      await d.db
        .command(h.ctxOf(c, p), (tx) => claimSeat(tx, p.actor.id))
        .catch((e) => log("warn", "seat claim failed", { err: (e as Error).message }));
    }
    await next();
  });
}

export function registerBillingRoutes(app: App, d: BillingDeps, h: RouteHelpers) {
  const { db, catalogue } = d;
  const { need, body, ctxOf } = h;

  app.get("/api/billing/catalogue", (c) => {
    need(c, "tenant.read");
    return c.json(publicCatalogue(catalogue));
  });

  // Device / app view: may this event push to the CRM, until when, and the soft limits.
  app.get("/api/entitlements", async (c) => {
    const p = need(c, "event.read");
    const eventId = c.req.query("event");
    if (!eventId || !UUID.test(eventId)) fail(400, "event query parameter (uuid) is required");
    if (!can(p, "event.read", { eventId: eventId! }).allow) fail(404, "not found");
    const out = await db.read(p.tenantId, async (q) => {
      const ev = (
        await q.query("select id from event where tenant_id = $1 and id = $2 and deleted_at is null", [
          p.tenantId,
          eventId,
        ])
      ).rows[0];
      if (!ev) return null;
      return eventEntitlement(q, p.tenantId, eventId!, catalogue);
    });
    if (!out) fail(404, "not found");
    return c.json(out);
  });

  app.get("/api/billing", async (c) => {
    const p = need(c, "billing.read");
    const vis = visibleEvents(p);
    const out = await db.read(p.tenantId, async (q) => {
      const licences = (await listLicences(q, p.tenantId)).filter(
        (l) => !l.eventId || vis === null || vis.includes(l.eventId),
      );
      const seats = (
        await q.query(
          "select s.licence_id, s.user_id, u.email, s.assigned_at from seat_assignment s left join app_user u on u.id = s.user_id where s.tenant_id = $1 order by s.assigned_at",
          [p.tenantId],
        )
      ).rows;
      const events = (
        await q.query(
          "select id, name, starts_on, ends_on from event where tenant_id = $1 and deleted_at is null and ($2::uuid[] is null or id = any($2)) order by starts_on nulls last, name",
          [p.tenantId, vis],
        )
      ).rows;
      const entitlements = [];
      for (const e of events)
        entitlements.push({
          ...(await eventEntitlement(q, p.tenantId, e.id, catalogue)),
          name: e.name,
          startsOn: e.starts_on,
          endsOn: e.ends_on,
        });
      const account = (
        await q.query("select stripe_customer_id is not null as has from billing_account where tenant_id = $1", [
          p.tenantId,
        ])
      ).rows[0];
      // seat holders only of the licences this reader may see (event managers: their events' passes)
      const visibleSeats = seats.filter((s) => licences.some((l) => l.id === s.licence_id));
      const alerts = (
        await q.query(
          "select id, kind, licence_id, detail, created_at from billing_alert where tenant_id = $1 and resolved_at is null order by created_at desc limit 50",
          [p.tenantId],
        )
      ).rows.filter((a) => !a.licence_id || licences.some((l) => l.id === a.licence_id));
      const devicePool = vis === null ? await devicePoolUsage(q, p.tenantId) : null;
      return {
        licences: licences.map((l) => ({
          ...l,
          usable: usable(l),
          seatsUsed: visibleSeats.filter((s) => s.licence_id === l.id).length,
        })),
        seats: visibleSeats.map((s) => ({
          licenceId: s.licence_id,
          userId: s.user_id,
          email: s.email,
          assignedAt: s.assigned_at,
        })),
        events: entitlements,
        hasCustomer: Boolean(account?.has),
        alerts: alerts.map((a) => ({
          id: a.id,
          kind: a.kind,
          licenceId: a.licence_id,
          detail: a.detail,
          createdAt: a.created_at,
        })),
        devicePool,
      };
    });
    return c.json({
      ...out,
      catalogue: publicCatalogue(catalogue),
      stripe: {
        configured: Boolean(d.stripe),
        testMode: d.stripe?.testMode ?? null,
        webhook: Boolean(d.webhookSecret),
      },
    });
  });

  app.get("/api/billing/usage", async (c) => {
    const p = need(c, "billing.read");
    const now = new Date();
    const from = c.req.query("from")
      ? new Date(c.req.query("from")!)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const to = c.req.query("to")
      ? new Date(c.req.query("to")!)
      : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    if (
      Number.isNaN(from.getTime()) ||
      Number.isNaN(to.getTime()) ||
      to <= from ||
      to.getTime() - from.getTime() > 400 * 86_400_000
    )
      fail(400, "from/to must be ISO dates, from < to, at most 400 days");
    const r = await db.read(p.tenantId, (q) => usageReport(q, p.tenantId, from, to));
    const vis = visibleEvents(p);
    if (vis !== null) {
      // event-scoped readers see only their events' rows
      for (const m of Object.keys(r.byEvent))
        for (const ev of Object.keys(r.byEvent[m]!)) if (!vis.includes(ev)) delete r.byEvent[m]![ev];
      for (const ev of Object.keys(r.devicePeaks)) if (!vis.includes(ev)) delete r.devicePeaks[ev];
      return c.json({ from: r.from, to: r.to, byEvent: r.byEvent, devicePeaks: r.devicePeaks });
    }
    return c.json(r);
  });

  // @relation(REQ-F-091, scope=range_start)
  // ---------- Stripe Checkout ----------
  // No transaction stays open across a Stripe call: (1) the pending licence is committed, (2) the
  // customer and the session are created with idempotency keys (tenant / licence), (3) the session id
  // is stored. A failed call leaves a pending licence without a session, which nothing can activate.
  const stripeFail = (e: unknown): never =>
    e instanceof StripeError
      ? fail(502, "the payment provider refused the request", { detail: e.message })
      : (() => {
          throw e;
        })();
  // @relation(REQ-F-091, scope=range_end)

  async function ensureCustomer(c: Ctx, p: ReturnType<typeof need>): Promise<string> {
    const have = await db.read(p.tenantId, (q) =>
      q.query("select stripe_customer_id from billing_account where tenant_id = $1", [p.tenantId]),
    );
    if (have.rows[0]) return have.rows[0].stripe_customer_id;
    const name = (await db.read(p.tenantId, (q) => q.query("select name from tenant where id = $1", [p.tenantId])))
      .rows[0].name as string;
    const cus = await d.stripe!.createCustomer({ tenantId: p.tenantId, name }).catch(stripeFail);
    return db.command(ctxOf(c, p), async (tx) => {
      const ins = await tx.q(
        "insert into billing_account (tenant_id, stripe_customer_id, livemode) values ($1, $2, $3) on conflict (tenant_id) do nothing",
        [p.tenantId, cus.id, Boolean(cus.livemode)],
      );
      if (ins.rowCount) await tx.audit("billing.customer_created", "billing_account", p.tenantId, { customer: cus.id });
      return (await tx.q("select stripe_customer_id from billing_account where tenant_id = $1", [p.tenantId])).rows[0]
        .stripe_customer_id as string;
    });
  }

  app.post("/api/billing/checkout", async (c) => {
    const p = need(c, "billing.manage");
    const b = await body(c, CheckoutBody);
    const plan = catalogue.plans[b.plan];
    if (!plan) fail(400, "unknown plan");
    if (!d.stripe) fail(503, "billing is not configured on this server (STRIPE_SECRET_KEY)");
    if (plan!.kind === "event_pass" && !b.eventId) fail(400, "an event pass needs eventId");
    if (plan!.kind !== "event_pass" && b.eventId) fail(400, "pools are workspace-wide; no eventId");
    if (plan!.kind !== "event_pass" && (b.quantity ?? 1) > plan!.maxUnits) fail(400, `at most ${plan!.maxUnits} units`);
    const quantity = plan!.kind === "event_pass" ? 1 : (b.quantity ?? 1);
    const amount = priceOf(plan!, quantity);
    type Step =
      { kind: "new"; id: string } | { kind: "existing"; id: string; session: string | null; createdAt: string };
    const step = async (): Promise<Step> =>
      db.command(ctxOf(c, p), async (tx): Promise<Step> => {
        let cover: { s: string; e: string; tz: string } | null = null;
        if (b.eventId) {
          // the event row lock serialises parallel checkouts of one event
          const ev = (
            await tx.q(
              "select id, starts_on::text as s, ends_on::text as e, time_zone from event where tenant_id = $1 and id = $2 and deleted_at is null for update",
              [p.tenantId, b.eventId],
            )
          ).rows[0];
          if (!ev) fail(404, "event not found");
          if (!ev.s || !ev.e)
            fail(409, "event_dates_missing", { message: "set the event's start and end dates before buying its pass" });
          // one pass covers at most maxEventDays calendar days; never an event that is over
          const max = (plan as { maxEventDays: number }).maxEventDays;
          if (daysBetween(ev.s, ev.e) > max)
            fail(409, "event_too_long", {
              message: `an event pass covers at most ${max} calendar days`,
              maxEventDays: max,
            });
          if (Date.parse(passValidUntil(ev.e, (plan as { graceDays: number }).graceDays, ev.time_zone)) < Date.now())
            fail(409, "event_over", { message: "this event is over; a pass for it could not be used" });
          const active = (
            await tx.q(
              "select id from licence where tenant_id = $1 and event_id = $2 and kind = 'event_pass' and status in ('active', 'past_due')",
              [p.tenantId, b.eventId],
            )
          ).rows[0];
          if (active) fail(409, "this event already has an active pass", { licenceId: active.id });
          const open = (
            await tx.q(
              "select id, checkout_session_id, created_at from licence where tenant_id = $1 and event_id = $2 and kind = 'event_pass' and status = 'pending'",
              [p.tenantId, b.eventId],
            )
          ).rows[0];
          if (open)
            return {
              kind: "existing",
              id: open.id,
              session: open.checkout_session_id,
              createdAt: new Date(open.created_at).toISOString(),
            };
          cover = { s: ev.s, e: ev.e, tz: ev.time_zone };
        }
        const row = (
          await tx.q(
            `insert into licence (tenant_id, kind, plan_key, status, event_id, staff_limit, device_limit, seats, grace_days, amount_cents, currency, created_by, covers_starts_on, covers_ends_on, time_zone)
             values ($1, $2, $3, 'pending', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) returning id`,
            [
              p.tenantId,
              plan!.kind,
              b.plan,
              b.eventId ?? null,
              plan!.kind === "event_pass" ? plan!.staffLimit : null,
              plan!.kind === "event_pass" ? plan!.deviceLimit : plan!.kind === "device_pool" ? quantity : null,
              plan!.kind === "seat_pool" ? quantity : null,
              plan!.kind === "event_pass" ? plan!.graceDays : 0,
              amount,
              catalogue.currency,
              p.ref,
              cover?.s ?? null,
              cover?.e ?? null,
              cover?.tz ?? null,
            ],
          )
        ).rows[0];
        await tx.audit("licence.checkout_started", "licence", row.id, {
          plan: b.plan,
          kind: plan!.kind,
          eventId: b.eventId ?? null,
          quantity,
          amountCents: amount,
          currency: catalogue.currency,
          covers: cover,
        });
        return { kind: "new", id: row.id as string };
      });
    // an open checkout of this event is reused (one payable session per event at a time)
    for (let i = 0; ; i++) {
      const st = await step();
      if (st.kind === "new") {
        const lic = st.id;
        const customer = await ensureCustomer(c, p);
        const session = await d
          .stripe!.createCheckoutSession({
            mode: plan!.kind === "event_pass" ? "payment" : "subscription",
            customer,
            licenceId: lic,
            tenantId: p.tenantId,
            productName: plan!.name[b.locale ?? "en"],
            unitAmount: plan!.kind === "event_pass" ? plan!.amountCents : plan!.amountCentsPerUnit,
            quantity,
            currency: catalogue.currency,
            successUrl: `${d.consoleUrl}/billing?checkout=success&licence=${lic}`,
            cancelUrl: `${d.consoleUrl}/billing?checkout=cancelled&licence=${lic}`,
            ...(b.locale ? { locale: b.locale } : {}),
          })
          .catch(stripeFail);
        await db.command(ctxOf(c, p), async (tx) => {
          await tx.q(
            "update licence set checkout_session_id = $3, updated_at = now() where tenant_id = $1 and id = $2 and status = 'pending'",
            [p.tenantId, lic, session.id],
          );
          await tx.audit("licence.checkout_session", "licence", lic, { session: session.id });
        });
        return c.json({ licenceId: lic, url: session.url, sessionId: session.id }, 201);
      }
      if (!st.session) {
        // the other request is still creating its session: wait for it (a failed one is closed after 2 min)
        if (Date.now() - Date.parse(st.createdAt) > 120_000) {
          await db.command(ctxOf(c, p), (tx) =>
            tx.q(
              "update licence set status = 'cancelled', updated_at = now() where tenant_id = $1 and id = $2 and status = 'pending' and checkout_session_id is null",
              [p.tenantId, st.id],
            ),
          );
          continue;
        }
        if (i > 100) fail(409, "checkout_in_progress", { licenceId: st.id });
        await new Promise((r) => setTimeout(r, 100));
        continue;
      }
      const session = await d.stripe!.getCheckoutSession(st.session).catch(stripeFail);
      if (session.status === "open" && session.url)
        return c.json({ licenceId: st.id, url: session.url, sessionId: session.id, reused: true }, 200);
      // paid meanwhile, or expired: settle it, then go again (409 "already active" or a new session)
      await reconcileLicence({ db, jobs: d.jobs, catalogue, stripe: d.stripe }, p.tenantId, st.id, "checkout");
      if (i > 3) fail(409, "checkout_in_progress", { licenceId: st.id });
    }
  });

  // the Checkout return page (and an admin) re-checks a pending licence against Stripe
  app.post("/api/billing/licences/:id/reconcile", async (c) => {
    const p = need(c, "billing.manage");
    const id = uuidParam(c, "id");
    const exists = (
      await db.read(p.tenantId, (q) =>
        q.query("select 1 from licence where tenant_id = $1 and id = $2", [p.tenantId, id]),
      )
    ).rowCount;
    if (!exists) fail(404, "not found");
    if (!d.stripe) fail(503, "billing is not configured on this server (STRIPE_SECRET_KEY)");
    const r = await reconcileLicence({ db, jobs: d.jobs, catalogue, stripe: d.stripe }, p.tenantId, id, p.ref).catch(
      stripeFail,
    );
    return c.json(r);
  });

  app.post("/api/billing/portal", async (c) => {
    const p = need(c, "billing.manage");
    if (!d.stripe) fail(503, "billing is not configured on this server (STRIPE_SECRET_KEY)");
    const acct = await db.read(p.tenantId, (q) =>
      q.query("select stripe_customer_id from billing_account where tenant_id = $1", [p.tenantId]),
    );
    if (!acct.rows[0]) fail(409, "no billing account yet: buy a pass first");
    const s = await d
      .stripe!.createPortalSession({ customer: acct.rows[0].stripe_customer_id, returnUrl: `${d.consoleUrl}/billing` })
      .catch(stripeFail);
    await db.command(ctxOf(c, p), (tx) => tx.audit("billing.portal_opened", "billing_account", p.tenantId, {}));
    return c.json({ url: s.url });
  });

  app.get("/api/billing/invoices", async (c) => {
    const p = need(c, "billing.manage");
    // refresh from Stripe when configured (webhooks keep the table current; this heals missed ones)
    if (d.stripe) {
      const acct = await db.read(p.tenantId, (q) =>
        q.query("select stripe_customer_id from billing_account where tenant_id = $1", [p.tenantId]),
      );
      if (acct.rows[0]) {
        try {
          const list = await d.stripe.listInvoices(acct.rows[0].stripe_customer_id);
          await db.command(ctxOf(c, p), async (tx) => {
            for (const inv of list.data)
              if (!inv.customer || inv.customer === acct.rows[0].stripe_customer_id) await upsertInvoice(tx, inv);
          });
        } catch (e) {
          log("warn", "invoice refresh failed", {
            err: e instanceof StripeError ? `${e.status} ${e.code ?? ""}` : (e as Error).message,
          });
        }
      }
    }
    const r = await db.read(p.tenantId, (q) =>
      q.query("select * from billing_invoice where tenant_id = $1 order by issued_at desc nulls last limit 100", [
        p.tenantId,
      ]),
    );
    return c.json(
      r.rows.map((x) => ({
        id: x.id,
        licenceId: x.licence_id,
        number: x.number,
        status: x.status,
        amountDue: x.amount_due,
        amountPaid: x.amount_paid,
        currency: x.currency,
        hostedInvoiceUrl: x.hosted_invoice_url,
        invoicePdf: x.invoice_pdf,
        issuedAt: x.issued_at,
      })),
    );
  });

  // @relation(REQ-F-092, scope=range_start)
  // ---------- seats: unlimited reassignment, effective at the next login ----------
  async function seatTarget(c: Ctx) {
    const p = need(c, "billing.manage");
    const licenceId = uuidParam(c, "id");
    const userId = uuidParam(c, "userId");
    return { p, licenceId, userId };
  }
  // @relation(REQ-F-092, scope=range_end)
  app.put("/api/billing/licences/:id/seats/:userId", async (c) => {
    const { p, licenceId, userId } = await seatTarget(c);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const l = (
        await tx.q("select * from licence where tenant_id = $1 and id = $2 for update", [p.tenantId, licenceId])
      ).rows[0];
      if (!l) fail(404, "not found");
      const lic = toLicence(l);
      if (!usable(lic)) fail(409, "the licence is not active");
      const member = (
        await tx.q("select role, event_scopes from membership where tenant_id = $1 and user_id = $2", [
          p.tenantId,
          userId,
        ])
      ).rows[0];
      if (!member) fail(404, "not a member of this workspace");
      if (lic.kind === "event_pass" && member.event_scopes && !member.event_scopes.includes(lic.eventId))
        fail(409, "the member has no access to this event");
      const cap = lic.kind === "seat_pool" ? lic.seats : lic.kind === "event_pass" ? lic.staffLimit : null;
      if (cap === null) fail(409, "this licence has no seats");
      const used = (
        await tx.q(
          "select count(*)::int as n, bool_or(user_id = $3) as mine from seat_assignment where tenant_id = $1 and licence_id = $2",
          [p.tenantId, licenceId, userId],
        )
      ).rows[0];
      if (used.mine) return { assigned: true, changed: false };
      if (used.n >= cap!) fail(409, "all seats are in use; remove a seat first", { seats: cap, used: used.n });
      await tx.q("insert into seat_assignment (tenant_id, licence_id, user_id, assigned_by) values ($1, $2, $3, $4)", [
        p.tenantId,
        licenceId,
        userId,
        p.ref,
      ]);
      await tx.q("delete from seat_block where tenant_id = $1 and licence_id = $2 and user_id = $3", [
        p.tenantId,
        licenceId,
        userId,
      ]);
      await tx.audit("seat.assigned", "licence", licenceId, { userId });
      return { assigned: true, changed: true };
    });
    return c.json(out);
  });

  app.delete("/api/billing/licences/:id/seats/:userId", async (c) => {
    const { p, licenceId, userId } = await seatTarget(c);
    const n = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q("select 1 from licence where tenant_id = $1 and id = $2 for update", [p.tenantId, licenceId]);
      const r = await tx.q("delete from seat_assignment where tenant_id = $1 and licence_id = $2 and user_id = $3", [
        p.tenantId,
        licenceId,
        userId,
      ]);
      if (r.rowCount) {
        // the previous holder's token refresh must not take the seat back before the admin gives it away
        await tx.q(
          "insert into seat_block (tenant_id, licence_id, user_id, blocked_by) values ($1, $2, $3, $4) on conflict do nothing",
          [p.tenantId, licenceId, userId, p.ref],
        );
        await tx.audit("seat.removed", "licence", licenceId, { userId });
      }
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ removed: true });
  });

  // @relation(REQ-F-092, scope=range_start)
  // Move a seat from one member to another in one transaction under the licence lock
  app.post("/api/billing/licences/:id/seats/move", async (c) => {
    const p = need(c, "billing.manage");
    const licenceId = uuidParam(c, "id");
    const b = await body(c, z.object({ from: z.uuid(), to: z.uuid() }).strict());
    if (b.from === b.to) fail(400, "from and to are the same member");
    await db.command(ctxOf(c, p), async (tx) => {
      const l = (
        await tx.q("select * from licence where tenant_id = $1 and id = $2 for update", [p.tenantId, licenceId])
      ).rows[0];
      if (!l) fail(404, "not found");
      if (!usable(toLicence(l))) fail(409, "the licence is not active");
      const member = (
        await tx.q("select role, event_scopes from membership where tenant_id = $1 and user_id = $2", [
          p.tenantId,
          b.to,
        ])
      ).rows[0];
      if (!member) fail(404, "not a member of this workspace");
      if (l.kind === "event_pass" && member.event_scopes && !member.event_scopes.includes(l.event_id))
        fail(409, "the member has no access to this event");
      const r = await tx.q("delete from seat_assignment where tenant_id = $1 and licence_id = $2 and user_id = $3", [
        p.tenantId,
        licenceId,
        b.from,
      ]);
      if (!r.rowCount) fail(409, "the 'from' member holds no seat of this licence");
      await tx.q(
        "insert into seat_assignment (tenant_id, licence_id, user_id, assigned_by) values ($1, $2, $3, $4) on conflict do nothing",
        [p.tenantId, licenceId, b.to, p.ref],
      );
      await tx.q(
        "insert into seat_block (tenant_id, licence_id, user_id, blocked_by) values ($1, $2, $3, $4) on conflict do nothing",
        [p.tenantId, licenceId, b.from, p.ref],
      );
      await tx.q("delete from seat_block where tenant_id = $1 and licence_id = $2 and user_id = $3", [
        p.tenantId,
        licenceId,
        b.to,
      ]);
      await tx.audit("seat.moved", "licence", licenceId, { from: b.from, to: b.to });
    });
    return c.json({ moved: true, from: b.from, to: b.to });
  });
  // @relation(REQ-F-092, scope=range_end)

  // ---------- Stripe webhook: signature-verified, idempotent per event id, order-safe ----------
  app.post("/api/billing/webhook", async (c) => {
    if (!d.webhookSecret) return c.json({ error: "webhooks are not configured" }, 503);
    const raw = await c.req.text();
    const v = verifyWebhook(raw, c.req.header("stripe-signature"), d.webhookSecret);
    if (!v.ok) {
      log("warn", "stripe webhook rejected", { reason: v.reason });
      return c.json({ error: "invalid signature" }, 400);
    }
    const ev = v.event;
    if (d.stripe && ev.livemode === d.stripe.testMode)
      return c.json({ error: "livemode does not match the configured key" }, 400);
    let tenantId: string | null;
    try {
      tenantId = await tenantOf(ev);
    } catch {
      // Stripe could not be asked for the customer: answer 5xx so that Stripe retries the delivery
      log("warn", "stripe webhook: customer lookup failed; asking Stripe to retry", { type: ev.type, event: ev.id });
      return c.json({ error: "temporarily unable to route the event" }, 503);
    }
    if (!tenantId) {
      log("info", "stripe webhook without a tenant; acknowledged", { type: ev.type, event: ev.id });
      return c.json({ received: true, ignored: "no tenant" });
    }
    // the current subscription state is fetched BEFORE the transaction (no transaction stays open
    // across a Stripe call); without it, the event's own `created` orders the updates.
    const obj = ev.data.object;
    const subId = ev.type.startsWith("customer.subscription.")
      ? obj?.id
      : ev.type.startsWith("checkout.session.")
        ? obj?.subscription
        : null;
    const fresh: StripeSubscription | null =
      d.stripe && typeof subId === "string" && /^sub_/.test(subId)
        ? await d.stripe.getSubscription(subId).catch(() => null)
        : null;
    try {
      const outcome = await db.command(system(tenantId, "stripe-webhook"), async (tx) => {
        const first = await tx.q(
          "insert into stripe_event (tenant_id, id, type, livemode, outcome) values ($1, $2, $3, $4, 'processing') on conflict do nothing returning id",
          [tenantId, ev.id, ev.type, ev.livemode],
        );
        if (!first.rowCount) return "duplicate";
        const o = await handleEvent(tx, ev, fresh);
        await tx.q("update stripe_event set outcome = $3 where tenant_id = $1 and id = $2", [tenantId, ev.id, o]);
        return o;
      });
      log("info", "stripe webhook", { type: ev.type, event: ev.id, outcome });
      return c.json({ received: true, outcome });
    } catch (e) {
      // never a permanent 5xx for a constraint of ours: record an alert, acknowledge
      const msg = (e as Error).message ?? "";
      if (/violates (unique|check|foreign key) constraint/.test(msg)) {
        await db.command(system(tenantId, "stripe-webhook"), async (tx) => {
          await tx.q(
            "insert into stripe_event (tenant_id, id, type, livemode, outcome) values ($1, $2, $3, $4, 'failed_alerted') on conflict do nothing",
            [tenantId, ev.id, ev.type, ev.livemode],
          );
          await alert(
            tx,
            "reconcile_failed",
            routingOf(obj).licenceId ?? null,
            `webhook ${ev.type} ${ev.id} could not be applied: ${msg.slice(0, 200)}`,
          );
        });
        log("error", "stripe webhook not applicable; alerted", { type: ev.type, event: ev.id });
        return c.json({ received: true, outcome: "failed_alerted" });
      }
      throw e;
    }
  });

  async function tenantOf(ev: StripeEvent): Promise<string | null> {
    const obj = ev.data.object;
    const routed = routingOf(obj).tenantId;
    if (routed && UUID.test(routed)) return routed;
    // charges and some invoices carry no metadata: ask Stripe for the customer (we set tenant_id there);
    // a failed lookup throws (the delivery is retried), a customer without our metadata is "no tenant"
    const cust = typeof obj?.customer === "string" ? obj.customer : null;
    if (cust && d.stripe) {
      // an unknown / deleted customer is "no tenant" (acknowledged); an outage throws (Stripe retries)
      const c = await d.stripe
        .getCustomer(cust)
        .catch((e) => (e instanceof StripeError && e.status === 404 ? null : Promise.reject(e)));
      const t = c?.metadata?.tenant_id;
      if (t && UUID.test(t)) return t;
    }
    return null;
  }

  /** the licence a payment belongs to: the pass's own payment intent, or a recorded subscription payment */
  async function licenceOfPayment(tx: Tx, pi: unknown) {
    if (typeof pi !== "string" || !/^pi_[A-Za-z0-9_]+$/.test(pi)) return null;
    const t = tx.ctx.tenantId;
    return (
      (
        await tx.q(
          "select id, status, disputed_from from licence where tenant_id = $1 and stripe_payment_intent = $2 for update",
          [t, pi],
        )
      ).rows[0] ??
      (
        await tx.q(
          "select l.id, l.status, l.disputed_from from licence_payment p join licence l on l.tenant_id = p.tenant_id and l.id = p.licence_id where p.tenant_id = $1 and p.payment_intent = $2 for update of l",
          [t, pi],
        )
      ).rows[0] ??
      null
    );
  }

  async function handleEvent(tx: Tx, ev: StripeEvent, fresh: StripeSubscription | null): Promise<string> {
    const obj = ev.data.object;
    const t = tx.ctx.tenantId;
    // the customer on the event must be this tenant's customer (defence in depth on top of the signature)
    if (typeof obj?.customer === "string") {
      const acct = (await tx.q("select stripe_customer_id from billing_account where tenant_id = $1", [t])).rows[0];
      if (acct && acct.stripe_customer_id !== obj.customer) {
        await alert(
          tx,
          "customer_mismatch",
          routingOf(obj).licenceId ?? null,
          `event ${ev.id} names customer ${String(obj.customer).slice(0, 40)}`,
        );
        return "customer_mismatch";
      }
    }
    const licenceId = routingOf(obj).licenceId;
    switch (ev.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        const l = await lockLicence(tx, licenceId);
        if (!l) return "unknown_licence";
        return activateFromSession(tx, d, l, obj, { via: ev.type, eventCreated: ev.created, subscription: fresh });
      }
      case "checkout.session.expired":
      case "checkout.session.async_payment_failed": {
        const l = await lockLicence(tx, licenceId);
        if (!l || l.status !== "pending") return "ignored";
        await tx.q(
          "update licence set status = 'cancelled', updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [t, l.id],
        );
        await tx.audit("licence.checkout_ended", "licence", l.id, { via: ev.type });
        return "cancelled";
      }
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        const l = await lockLicence(tx, licenceId);
        if (!l || l.kind === "event_pass") return "ignored";
        // apply the subscription's current state when Stripe gave it to us; otherwise never let an
        // older event overwrite a newer one
        const created = Number(ev.created ?? 0);
        if (!fresh && created < Number(l.stripe_state_at ?? 0)) return "stale_ignored";
        const sub = fresh ?? obj;
        const map: Record<string, string> = {
          active: "active",
          trialing: "active",
          past_due: "past_due",
          unpaid: "cancelled",
          canceled: "cancelled",
          incomplete_expired: "cancelled",
        };
        const deleted = ev.type === "customer.subscription.deleted" || sub.status === "canceled";
        const qty = Number(sub.items?.data?.[0]?.quantity ?? sub.quantity ?? 0) || null;
        const periodEnd = Number(sub.items?.data?.[0]?.current_period_end ?? sub.current_period_end ?? 0);
        const until = periodEnd ? new Date(periodEnd * 1000).toISOString() : null;
        if (l.status === "pending" && !deleted) {
          // before the checkout event: keep the state for the activation (P2e), stay pending
          await tx.q(
            "update licence set valid_until = coalesce($3, valid_until), seats = case when kind = 'seat_pool' then coalesce($4, seats) else seats end, stripe_state_at = greatest(stripe_state_at, $5), updated_at = now() where tenant_id = $1 and id = $2",
            [t, l.id, until, qty, created],
          );
          return "awaiting_checkout";
        }
        if (["refunded", "disputed"].includes(l.status)) return "ignored";
        const status = deleted ? "cancelled" : (map[sub.status] ?? l.status);
        await tx.q(
          `update licence set status = $3, seats = case when kind = 'seat_pool' then coalesce($4, seats) else seats end,
             device_limit = case when kind = 'device_pool' then coalesce($4, device_limit) else device_limit end,
             valid_until = coalesce($5, valid_until), stripe_subscription_id = coalesce(stripe_subscription_id, $6), stripe_state_at = greatest(stripe_state_at, $7),
             updated_at = now(), version = version + 1
           where tenant_id = $1 and id = $2`,
          [t, l.id, status, qty, until, sub.id ?? null, created],
        );
        // a bigger pool: seats an admin took away (handover blocks) can be claimed again
        if (l.kind === "seat_pool" && qty && qty > Number(l.seats ?? 0))
          await tx.q("delete from seat_block where tenant_id = $1 and licence_id = $2", [t, l.id]);
        // shrinking a pool drops the newest seats beyond the new size
        if (l.kind === "seat_pool" && qty) {
          await tx.q(
            "delete from seat_assignment where tenant_id = $1 and licence_id = $2 and user_id in (select user_id from seat_assignment where tenant_id = $1 and licence_id = $2 order by assigned_at desc offset $3)",
            [t, l.id, qty],
          );
        }
        await tx.audit("licence.subscription_changed", "licence", l.id, {
          status,
          quantity: qty,
          event: ev.id,
          source: fresh ? "retrieved" : "event",
        });
        return status;
      }
      case "invoice.finalized":
      case "invoice.paid":
      case "invoice.payment_succeeded":
      case "invoice.payment_failed":
      case "invoice.voided": {
        await upsertInvoice(tx, obj as StripeInvoice);
        const l = await lockLicence(tx, licenceId);
        // remember which payment paid this licence, so refunds and disputes find it
        const pi =
          typeof obj.payment_intent === "string"
            ? obj.payment_intent
            : obj.payments?.data?.find((x: any) => typeof x?.payment?.payment_intent === "string")?.payment
                ?.payment_intent;
        if (l && typeof pi === "string" && /^pi_[A-Za-z0-9_]+$/.test(pi) && ev.type !== "invoice.payment_failed") {
          await tx.q(
            "insert into licence_payment (tenant_id, payment_intent, licence_id, invoice_id) values ($1, $2, $3, $4) on conflict do nothing",
            [t, pi, l.id, typeof obj.id === "string" ? obj.id.slice(0, 255) : null],
          );
        }
        if (ev.type === "invoice.payment_failed" && l && l.kind !== "event_pass" && l.status === "active") {
          await tx.q("update licence set status = 'past_due', updated_at = now() where tenant_id = $1 and id = $2", [
            t,
            l.id,
          ]);
          await tx.audit("licence.past_due", "licence", l.id, { invoice: obj.id });
        }
        return "invoice_recorded";
      }
      case "charge.refunded": {
        const l = await licenceOfPayment(tx, obj.payment_intent);
        if (!l || l.status === "refunded") return "ignored";
        if (!obj.refunded) {
          // policy: a partial refund is a goodwill credit; the licence stays
          await tx.audit("licence.partial_refund", "licence", l.id, {
            amountRefunded: Number(obj.amount_refunded ?? 0),
            event: ev.id,
          });
          return "partial_refund_logged";
        }
        await tx.q(
          "update licence set status = 'refunded', updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [t, l.id],
        );
        await tx.audit("licence.refunded", "licence", l.id, { event: ev.id });
        return "refunded";
      }
      // a dispute (chargeback) suspends the licence; won -> restored, lost -> refunded
      case "charge.dispute.created":
      case "charge.dispute.funds_withdrawn": {
        const l = await licenceOfPayment(tx, obj.payment_intent);
        if (!l || ["refunded", "disputed"].includes(l.status)) return "ignored";
        await tx.q(
          "update licence set status = 'disputed', disputed_from = status, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [t, l.id],
        );
        await tx.audit("licence.disputed", "licence", l.id, { event: ev.id });
        return "disputed";
      }
      case "charge.dispute.closed": {
        const l = await licenceOfPayment(tx, obj.payment_intent);
        if (!l || l.status !== "disputed") return "ignored";
        const won = obj.status === "won" || obj.status === "warning_closed";
        await tx.q(
          "update licence set status = $3, disputed_from = null, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [t, l.id, won ? (l.disputed_from ?? "active") : "refunded"],
        );
        await tx.audit(won ? "licence.dispute_won" : "licence.dispute_lost", "licence", l.id, { event: ev.id });
        return won ? "dispute_won" : "dispute_lost";
      }
      default:
        return "ignored";
    }
  }

  async function upsertInvoice(tx: Tx, inv: StripeInvoice) {
    if (!/^in_[A-Za-z0-9_]+$/.test(inv.id ?? "")) return;
    const lic = routingOf(inv).licenceId;
    await tx.q(
      `insert into billing_invoice (tenant_id, id, licence_id, number, status, amount_due, amount_paid, currency, hosted_invoice_url, invoice_pdf, issued_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (tenant_id, id) do update set number = excluded.number, status = excluded.status, amount_due = excluded.amount_due, amount_paid = excluded.amount_paid,
         hosted_invoice_url = excluded.hosted_invoice_url, invoice_pdf = excluded.invoice_pdf, licence_id = coalesce(billing_invoice.licence_id, excluded.licence_id), updated_at = now()`,
      [
        tx.ctx.tenantId,
        inv.id,
        lic && UUID.test(lic) ? lic : null,
        inv.number ?? null,
        inv.status ?? "draft",
        inv.amount_due ?? 0,
        inv.amount_paid ?? 0,
        (inv.currency ?? catalogue.currency).toLowerCase(),
        safeUrl(inv.hosted_invoice_url),
        safeUrl(inv.invoice_pdf),
        inv.created ? new Date(inv.created * 1000).toISOString() : null,
      ],
    );
  }
}

/** Only Stripe-hosted https links are stored and shown (they are opened from the console). */
function safeUrl(u: string | null | undefined): string | null {
  if (!u) return null;
  try {
    const x = new URL(u);
    return x.protocol === "https:" && (x.hostname === "stripe.com" || x.hostname.endsWith(".stripe.com"))
      ? x.toString()
      : null;
  } catch {
    return null;
  }
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/billing/checkout */
export const CheckoutBody = z
  .object({
    plan: z.string().regex(/^[a-z0-9_-]{1,64}$/),
    eventId: z.uuid().optional(),
    quantity: z.number().int().min(1).max(10_000).optional(),
    locale: z.enum(["de", "en"]).optional(),
  })
  .strict();
