// Commercial edge cases: event pass rules, Stripe event ordering and disputes, seats and the
// concurrent-device meter. Every test names its REQ/SPEC id.
// Catalogue: no trial allowance (trialCrmLeads 0), so only a pass or a seat lets a lead reach the CRM.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { FakeStripe } from "../helpers/stripe-fake.ts";
import { syncTokenFor, TestDevice } from "../helpers/sync.ts";
import { DEFAULT_CATALOGUE, type Catalogue } from "../../apps/api/src/billing/plans.ts";
import { crmLicenceGate } from "../../apps/api/src/billing/entitlements.ts";
import { reconcileTenant } from "../../apps/api/src/billing/reconcile.ts";

const catalogue: Catalogue = { ...DEFAULT_CATALOGUE, trialCrmLeads: 0 };
const stripe = new FakeStripe();
let h: Harness;
before(async () => {
  h = await harness({
    licence: crmLicenceGate(catalogue),
    service: {
      catalogue,
      stripe: stripe.client(),
      webhookSecret: stripe.webhookSecret,
      consoleUrl: "https://app.leadfair.test/console",
    },
  });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
const dated = async (name: string, from = -1, to = 2) => {
  const ws = await h.workspace(name);
  const r = await h.call("PATCH", `/api/events/${ws.eventId}`, {
    token: ws.ownerToken,
    body: { startsOn: day(from), endsOn: day(to) },
  });
  assert.equal(r.status, 200, r.text);
  return ws;
};
const deliver = (ev: { body: string; signature: string }): Promise<{ status: number; json: any }> =>
  Promise.resolve(
    h.app.request("/api/billing/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": ev.signature },
      body: ev.body,
    }),
  ).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const licence = async (ws: Ws, id: string) =>
  (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find((l: any) => l.id === id);
const syncOf = async (ws: Ws, id: string) =>
  ((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json as any).sync;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
async function buyPass(ws: Ws, plan = "event_s") {
  const co = await h.call("POST", "/api/billing/checkout", {
    token: ws.ownerToken,
    body: { plan, eventId: ws.eventId },
  });
  assert.equal(co.status, 201, co.text);
  assert.equal(
    (await deliver(stripe.event("checkout.session.completed", stripe.paid(co.json.sessionId)))).json.outcome,
    "activated",
  );
  return co.json as { licenceId: string; sessionId: string };
}
async function buySeats(ws: Ws, quantity: number) {
  const co = await h.call("POST", "/api/billing/checkout", { token: ws.ownerToken, body: { plan: "seats", quantity } });
  assert.equal(co.status, 201, co.text);
  assert.equal(
    (await deliver(stripe.event("checkout.session.completed", stripe.paid(co.json.sessionId)))).json.outcome,
    "activated",
  );
  return co.json as { licenceId: string; sessionId: string };
}
const member = async (ws: Ws, role: string, prefix: string) => {
  const email = `${prefix}-${randomUUID().slice(0, 6)}@rev.test`;
  const r = await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role } });
  assert.ok(r.status < 300, r.text);
  return { id: r.json.userId as string, token: await h.login(email, false) };
};

// @relation(REQ-F-091, scope=range_start)
describe("event pass rules", () => {
  // @relation(REQ-F-091, scope=range_start)
  test("a pass covers at most 7 calendar days, never an event that is over; dates and identity are locked once bought", async () => {
    const long = await dated("LongCo", 0, 9);
    const r = await h.call("POST", "/api/billing/checkout", {
      token: long.ownerToken,
      body: { plan: "event_s", eventId: long.eventId },
    });
    assert.deepEqual([r.status, r.json.error], [409, "event_too_long"], r.text);
    const over = await dated("OverCo", -40, -38);
    const r2 = await h.call("POST", "/api/billing/checkout", {
      token: over.ownerToken,
      body: { plan: "event_s", eventId: over.eventId },
    });
    assert.deepEqual([r2.status, r2.json.error], [409, "event_over"], r2.text);
    const ws = await dated("LockCo");
    const { licenceId } = await buyPass(ws);
    for (const b of [{ endsOn: day(30) }, { startsOn: day(-3) }, { name: "Another show" }]) {
      const p = await h.call("PATCH", `/api/events/${ws.eventId}`, { token: ws.ownerToken, body: b });
      assert.deepEqual(
        [p.status, p.json.error],
        [409, "event_locked"],
        `${JSON.stringify(b)} must be refused after purchase`,
      );
    }
    assert.equal(
      (await h.call("PATCH", `/api/events/${ws.eventId}`, { token: ws.ownerToken, body: { booth: "Hall 4, B12" } }))
        .status,
      200,
      "booth and venue stay editable",
    );
    // a support/admin override is possible, audited with its reason, and never widens what was paid for
    const before = await licence(ws, licenceId);
    const o = await h.call("PATCH", `/api/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { endsOn: day(20), override: { reason: "venue moved the show by one day (ticket 4711)" } },
    });
    assert.equal(o.status, 200, o.text);
    const after = await licence(ws, licenceId);
    assert.deepEqual(
      [after.coversStartsOn, after.coversEndsOn, after.validUntil],
      [before.coversStartsOn, before.coversEndsOn, before.validUntil],
    );
    const audit = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select diff as data from audit_log where action = 'event.locked_fields_overridden'"),
      )
    ).rows;
    assert.equal(audit.length, 1);
    assert.match(JSON.stringify(audit[0].data), /ticket 4711/);
  });
  // @relation(REQ-F-091, scope=range_end)

  // @relation(REQ-F-091, scope=range_start)
  test("a lead captured during the paid days still reaches the CRM when it syncs after the pass ended; captures outside the days wait", async () => {
    const ws = await dated("LateCo", -2, 0);
    const { licenceId } = await buyPass(ws);
    // the pass is over (status expired by the sweep), but the lead was captured yesterday and arrives within the grace window
    await h.db.command(sys(ws), (tx) => tx.q("update licence set status = 'expired' where id = $1", [licenceId]));
    const yesterday = new Date(Date.now() - 86_400_000).toISOString();
    const late = h.lead(ws.eventId, {
      contact: { lastName: "Late", email: `late-${randomUUID().slice(0, 6)}@late.test` },
      capturedAt: yesterday,
    });
    assert.equal((await h.call("PUT", `/api/leads/${late.id}`, { token: ws.deviceKey, body: late })).status, 200);
    await h.until(async () => (await syncOf(ws, late.id)).status === "synced");
    // a capture dated after the event is not covered: it is stored and waits, with a reason
    const after = h.lead(ws.eventId, {
      contact: { lastName: "After", email: `after-${randomUUID().slice(0, 6)}@late.test` },
      capturedAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    });
    assert.equal((await h.call("PUT", `/api/leads/${after.id}`, { token: ws.deviceKey, body: after })).status, 200);
    await h.until(async () => /outside the paid event days/.test((await syncOf(ws, after.id)).waiting ?? ""));
  });
  // @relation(REQ-F-091, scope=range_end)

  // @relation(REQ-F-091, scope=range_start)
  test("a second checkout for the same event reuses the open session; a second paid pass is refunded automatically and alerted, never a 500", async () => {
    const ws = await dated("DupCo");
    const [c1, c2] = await Promise.all(
      [1, 2].map(() =>
        h.call("POST", "/api/billing/checkout", {
          token: ws.ownerToken,
          body: { plan: "event_s", eventId: ws.eventId },
        }),
      ),
    );
    assert.deepEqual([c1.status, c2.status].sort(), [200, 201], `${c1.text} ${c2.text}`);
    assert.equal(c1.json.sessionId, c2.json.sessionId, "one open session per event");
    assert.equal(c1.json.licenceId, c2.json.licenceId);
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", stripe.paid(c1.json.sessionId)))).json.outcome,
      "activated",
    );
    // a second session that was paid anyway (e.g. opened in a tab before the first one completed)
    const cust = stripe.sessions.get(c1.json.sessionId).customer;
    const lic2 = (
      await h.db.command(sys(ws), (tx) =>
        tx.q(
          "insert into licence (tenant_id, kind, plan_key, status, event_id, staff_limit, device_limit, grace_days, amount_cents, currency, created_by) values ($1, 'event_pass', 'event_s', 'pending', $2, 5, 5, 14, 49000, 'eur', 'test') returning id",
          [ws.tenantId, ws.eventId],
        ),
      )
    ).rows[0].id;
    const s2 = await stripe.client().createCheckoutSession({
      mode: "payment",
      customer: cust,
      licenceId: lic2,
      tenantId: ws.tenantId,
      productName: "x",
      unitAmount: 49_000,
      quantity: 1,
      currency: "eur",
      successUrl: "https://x.test/ok",
      cancelUrl: "https://x.test/no",
    });
    await h.db.command(sys(ws), (tx) =>
      tx.q("update licence set checkout_session_id = $2 where id = $1", [lic2, s2.id]),
    );
    const r = await deliver(stripe.event("checkout.session.completed", stripe.paid(s2.id)));
    assert.deepEqual([r.status, r.json.outcome], [200, "duplicate_pass"]);
    await h.until(async () =>
      stripe.refunds.some((x) => x.payment_intent === stripe.sessions.get(s2.id).payment_intent),
    );
    assert.equal(
      stripe.refunds.find((x) => x.payment_intent === stripe.sessions.get(s2.id).payment_intent)!.idempotencyKey,
      `lc-refund-${lic2}`,
    );
    await h.until(async () => (await licence(ws, lic2)).status === "refunded");
    const alerts = (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.alerts as any[];
    assert.ok(
      alerts.some((a) => a.kind === "duplicate_pass" && a.licenceId === lic2),
      JSON.stringify(alerts),
    );
  });
  // @relation(REQ-F-091, scope=range_end)

  // @relation(REQ-F-091, scope=range_start)
  test("a lost webhook: the return page and the reconcile job activate the paid pass from the Checkout Session", async () => {
    const ws = await dated("LostCo");
    const co = await h.call("POST", "/api/billing/checkout", {
      token: ws.ownerToken,
      body: { plan: "event_s", eventId: ws.eventId },
    });
    assert.equal(co.status, 201);
    stripe.paid(co.json.sessionId); // paid at Stripe, but no webhook ever arrives
    const r = await h.call("POST", `/api/billing/licences/${co.json.licenceId}/reconcile`, { token: ws.ownerToken });
    assert.deepEqual([r.status, r.json.status, r.json.outcome], [200, "active", "activated"], r.text);
    // the periodic job does the same for every pending licence of a tenant
    const ws2 = await dated("LostCo2");
    const co2 = await h.call("POST", "/api/billing/checkout", {
      token: ws2.ownerToken,
      body: { plan: "event_s", eventId: ws2.eventId },
    });
    stripe.paid(co2.json.sessionId);
    const out = await reconcileTenant({ db: h.db, jobs: h.jobs, catalogue, stripe: stripe.client() }, ws2.tenantId, {
      minAgeMs: 0,
    });
    assert.equal(out.activated, 1);
    assert.equal((await licence(ws2, co2.json.licenceId)).status, "active");
    // a terminal mismatch is not settled silently: it becomes an admin alert
    const ws3 = await dated("MisCo");
    const co3 = await h.call("POST", "/api/billing/checkout", {
      token: ws3.ownerToken,
      body: { plan: "event_s", eventId: ws3.eventId },
    });
    const bad = await deliver(
      stripe.event("checkout.session.completed", {
        ...stripe.paid(co3.json.sessionId),
        amount_total: 100,
        amount_subtotal: 100,
      }),
    );
    assert.equal(bad.json.outcome, "amount_mismatch");
    assert.ok(
      ((await h.call("GET", "/api/billing", { token: ws3.ownerToken })).json.alerts as any[]).some(
        (a) => a.kind === "amount_mismatch",
      ),
    );
  });
  // @relation(REQ-F-091, scope=range_end)

  test("SPEC-22 tax on top of the price (amount_total > amount_subtotal) still activates the pass", async () => {
    const ws = await dated("TaxCo");
    const co = await h.call("POST", "/api/billing/checkout", {
      token: ws.ownerToken,
      body: { plan: "event_s", eventId: ws.eventId },
    });
    const r = await deliver(
      stripe.event("checkout.session.completed", {
        ...stripe.paid(co.json.sessionId),
        amount_subtotal: 49_000,
        amount_total: 58_310,
      }),
    );
    assert.equal(r.json.outcome, "activated");
  });
});
// @relation(REQ-F-091, scope=range_end)

describe("Stripe ordering, disputes, routing", () => {
  test("SPEC-22 an older subscription event never overwrites a newer one; a pool always gets an end date", async () => {
    const ws = await h.workspace("OrderCo");
    const co = await h.call("POST", "/api/billing/checkout", {
      token: ws.ownerToken,
      body: { plan: "seats", quantity: 3 },
    });
    const s = stripe.sessions.get(co.json.sessionId);
    // subscription.updated arrives before checkout.session.completed
    const now = Math.floor(Date.now() / 1000);
    const sub = (st: string, end: number, qty: number) => ({
      id: s.subscription,
      object: "subscription",
      customer: s.customer,
      status: st,
      metadata: { tenant_id: ws.tenantId, licence_id: co.json.licenceId },
      items: { data: [{ quantity: qty, current_period_end: end }] },
    });
    stripe.subscriptions.delete(s.subscription); // Stripe unreachable for the re-fetch: the event order decides
    await deliver(
      stripe.event("customer.subscription.updated", sub("active", now + 30 * 86400, 3), { created: now - 5 }),
    );
    await deliver(stripe.event("checkout.session.completed", stripe.paid(co.json.sessionId), { created: now - 4 }));
    let l = await licence(ws, co.json.licenceId);
    assert.equal(l.status, "active");
    assert.ok(l.validUntil, "a pool is never valid without an end date");
    assert.equal(
      l.validUntil,
      new Date((now + 30 * 86400) * 1000).toISOString(),
      "the period end of the earlier subscription event is kept",
    );
    await deliver(stripe.event("customer.subscription.updated", sub("active", now + 60 * 86400, 5), { created: now }));
    const older = await deliver(
      stripe.event("customer.subscription.updated", sub("past_due", now + 30 * 86400, 3), { created: now - 3 }),
    );
    assert.equal(older.json.outcome, "stale_ignored");
    l = await licence(ws, co.json.licenceId);
    assert.deepEqual(
      [l.status, l.seats, l.validUntil],
      ["active", 5, new Date((now + 60 * 86400) * 1000).toISOString()],
    );
  });

  test("SPEC-22 a dispute suspends the licence, a won dispute restores it; a subscription refund is found through its invoice", async () => {
    const ws = await dated("DispCo");
    const { licenceId, sessionId } = await buyPass(ws);
    const s = stripe.sessions.get(sessionId);
    const dispute = (st: string) => ({
      id: "dp_1",
      object: "dispute",
      status: st,
      charge: "ch_1",
      payment_intent: s.payment_intent,
      metadata: { tenant_id: ws.tenantId },
    });
    assert.equal(
      (await deliver(stripe.event("charge.dispute.created", dispute("needs_response")))).json.outcome,
      "disputed",
    );
    assert.equal((await licence(ws, licenceId)).usable, false);
    assert.equal((await deliver(stripe.event("charge.dispute.closed", dispute("won")))).json.outcome, "dispute_won");
    assert.equal((await licence(ws, licenceId)).status, "active");
    // a partial refund is a goodwill credit: logged, the pass stays
    assert.equal(
      (
        await deliver(
          stripe.event("charge.refunded", {
            id: "ch_1",
            object: "charge",
            refunded: false,
            amount_refunded: 100,
            payment_intent: s.payment_intent,
            customer: s.customer,
            metadata: { tenant_id: ws.tenantId },
          }),
        )
      ).json.outcome,
      "partial_refund_logged",
    );
    // seat pool: the charge is matched through the invoice payment recorded on invoice.paid
    const ws2 = await h.workspace("SubRefCo");
    const seats = await buySeats(ws2, 2);
    const cus = stripe.sessions.get(seats.sessionId).customer;
    const inv = stripe.addInvoice(
      cus,
      {},
      {
        parent: { subscription_details: { metadata: { tenant_id: ws2.tenantId, licence_id: seats.licenceId } } },
        payments: { data: [{ payment: { payment_intent: "pi_subpay1" } }] },
      },
    );
    await deliver(stripe.event("invoice.paid", inv));
    assert.equal(
      (
        await deliver(
          stripe.event("charge.refunded", {
            id: "ch_2",
            object: "charge",
            refunded: true,
            payment_intent: "pi_subpay1",
            customer: cus,
            metadata: { tenant_id: ws2.tenantId },
          }),
        )
      ).json.outcome,
      "refunded",
    );
    assert.equal((await licence(ws2, seats.licenceId)).status, "refunded");
  });

  test("SPEC-22 while Stripe cannot be asked for the customer, an unroutable event is retried (5xx), not dropped", async () => {
    const ws = await dated("RouteCo");
    const { sessionId } = await buyPass(ws);
    stripe.failCustomerLookups = true;
    try {
      const r = await deliver(
        stripe.event("charge.refunded", {
          id: "ch_9",
          object: "charge",
          refunded: true,
          payment_intent: stripe.sessions.get(sessionId).payment_intent,
          customer: stripe.sessions.get(sessionId).customer,
          metadata: {},
        }),
      );
      assert.equal(r.status, 503);
    } finally {
      stripe.failCustomerLookups = false;
    }
    // a customer Stripe does not know (deleted) is no tenant: acknowledged, not retried forever
    const gone = await deliver(
      stripe.event("charge.refunded", {
        id: "ch_8",
        object: "charge",
        refunded: true,
        payment_intent: "pi_x",
        customer: "cus_deleted1",
        metadata: {},
      }),
    );
    assert.deepEqual([gone.status, gone.json.ignored], [200, "no tenant"]);
  });
});

// @relation(REQ-F-092, scope=range_start)
describe("seats", () => {
  // @relation(REQ-F-092, scope=range_start)
  test("every capturing role needs a seat; a seatless capture is stored, flagged as overage and never reaches the CRM under the pool", async () => {
    const ws = await h.workspace("SeatRule");
    await buySeats(ws, 1);
    const A = await member(ws, "booth_staff", "a");
    const B = await member(ws, "booth_staff", "b");
    const M = await member(ws, "event_manager", "m");
    assert.equal((await syncTokenFor(h, A.token)).status, 200, "A takes the one seat");
    assert.equal((await syncTokenFor(h, B.token)).status, 402);
    assert.equal(
      (await syncTokenFor(h, M.token)).status,
      402,
      "an event manager captures too: no seat, no capture session",
    );
    const la = h.lead(ws.eventId, {
      contact: { lastName: "Seated", email: `seated-${randomUUID().slice(0, 6)}@s.test` },
    });
    const lb = h.lead(ws.eventId, {
      contact: { lastName: "Seatless", email: `seatless-${randomUUID().slice(0, 6)}@s.test` },
    });
    assert.equal((await h.call("PUT", `/api/leads/${la.id}`, { token: A.token, body: la })).status, 200);
    assert.equal(
      (await h.call("PUT", `/api/leads/${lb.id}`, { token: B.token, body: lb })).status,
      200,
      "capture is never refused (ADR-017)",
    );
    await h.until(async () => (await syncOf(ws, la.id)).status === "synced");
    await h.until(async () => /without a seat/.test((await syncOf(ws, lb.id)).waiting ?? ""));
    const ent = (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.equal(ent.overage.seats, 1, "one lead captured without a seat");
    // a device key is no person: it holds no seat, so its leads are not covered by a seat pool either
    const lk = h.lead(ws.eventId, {
      contact: { lastName: "Keyed", email: `keyed-${randomUUID().slice(0, 6)}@s.test` },
    });
    await h.call("PUT", `/api/leads/${lk.id}`, { token: ws.deviceKey, body: lk });
    await h.until(async () => /without a seat/.test((await syncOf(ws, lk.id)).waiting ?? ""));
  });
  // @relation(REQ-F-092, scope=range_end)

  // @relation(REQ-F-092, scope=range_start)
  test("a removed seat is not taken back by the previous holder's token refresh; the atomic move works in one call", async () => {
    const ws = await h.workspace("MoveCo");
    const { licenceId } = await buySeats(ws, 1);
    const A = await member(ws, "booth_staff", "a");
    const B = await member(ws, "booth_staff", "b");
    assert.equal((await syncTokenFor(h, A.token)).status, 200);
    const seat = `/api/billing/licences/${licenceId}/seats`;
    assert.equal((await h.call("DELETE", `${seat}/${A.id}`, { token: ws.ownerToken })).status, 200);
    assert.equal(
      (await syncTokenFor(h, A.token)).status,
      402,
      "A's refresh between the admin's two calls does not re-claim",
    );
    assert.equal((await h.call("PUT", `${seat}/${B.id}`, { token: ws.ownerToken })).status, 200);
    assert.equal((await syncTokenFor(h, B.token)).status, 200);
    const mv = await h.call("POST", `${seat}/move`, { token: ws.ownerToken, body: { from: B.id, to: A.id } });
    assert.equal(mv.status, 200, mv.text);
    assert.equal((await syncTokenFor(h, A.token)).status, 200);
    assert.equal((await syncTokenFor(h, B.token)).status, 402);
  });
  // @relation(REQ-F-092, scope=range_end)
});
// @relation(REQ-F-092, scope=range_end)

describe("concurrent-device meter (SPEC-22)", () => {
  test("every capture path counts, on the device-local event day; the device pool is compared tenant-wide", async () => {
    const ws = await dated("MeterCo", -2, 2);
    for (let i = 0; i < 3; i++) {
      const l = h.lead(ws.eventId, {
        contact: { lastName: `W${i}`, email: `w${i}-${randomUUID().slice(0, 6)}@m.test` },
      });
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    }
    const d = new TestDevice();
    const yesterday = new Date(Date.now() - 86_400_000);
    const old = d.create(ws.eventId, {
      source: "manual",
      capturedAt: yesterday.toISOString(),
      contact: { firstName: "Off", lastName: "Line", email: "off@m.test" },
    });
    await d.send(h, ws.deviceKey, [old]);
    const rows = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select day::text as day, device_id from device_activity order by day"),
      )
    ).rows;
    const today = day(0);
    assert.ok(
      rows.some((r) => r.day === today && r.device_id.startsWith("apikey:")),
      `web/API capture counted: ${JSON.stringify(rows)}`,
    );
    assert.ok(
      rows.some(
        (r) =>
          r.day === yesterday.toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }) &&
          !r.device_id.startsWith("apikey:"),
      ),
      `offline capture counted on its capture day: ${JSON.stringify(rows)}`,
    );
    // device pool of 1, two events with one device each on the same day: tenant-wide peak 2 -> overage 1
    const ev2 = (
      await h.call("POST", "/api/events", {
        token: ws.ownerToken,
        body: {
          slug: "second",
          name: "Second",
          startsOn: day(-1),
          endsOn: day(1),
          questionnaire: { id: "q", title: "Q", questions: [{ id: "n", label: "N", type: "text" }] },
        },
      })
    ).json;
    const key2 = (
      await h.call("POST", "/api/api-keys", {
        token: ws.ownerToken,
        body: { name: "dev2", scopes: ["event.read", "lead.capture"] },
      })
    ).json.key;
    const l2 = h.lead(ev2.id, { answers: {}, contact: { lastName: "E2", email: "e2@m.test" } });
    assert.equal((await h.call("PUT", `/api/leads/${l2.id}`, { token: key2, body: l2 })).status, 200);
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "insert into licence (tenant_id, kind, plan_key, status, device_limit, amount_cents, currency, created_by, valid_from, valid_until, activated_at) values ($1, 'device_pool', 'devices', 'active', 1, 1900, 'eur', 'test', now() - interval '3 days', now() + interval '20 days', now())",
        [ws.tenantId],
      ),
    );
    const bill = (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json;
    assert.equal(bill.devicePool.peak, 2, JSON.stringify(bill.devicePool));
    assert.equal(bill.devicePool.overage, 1);
  });
});
