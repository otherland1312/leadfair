// @relation(TST-043, REQ-F-091, TST-044, REQ-F-092, scope=file)
// Billing (SPEC-22, ADR-017): event pass checkout -> signed webhook -> usable pass, webhook signature + idempotency + tampering, the CRM licence gate with the trial
// allowance and the backfill after purchase (leads are never lost), seat pool reassignment
// , invoices, portal, subscription changes, refunds, permissions.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, TEST_KEYS, type Harness } from "../helpers/harness.ts";
import { FakeStripe } from "../helpers/stripe-fake.ts";
import { syncTokenFor } from "../helpers/sync.ts";
import { DEFAULT_CATALOGUE, type Catalogue } from "../../apps/api/src/billing/plans.ts";
import { crmLicenceGate, passValidUntil } from "../../apps/api/src/billing/entitlements.ts";
import { createApp } from "../../apps/api/src/app.ts";

const catalogue: Catalogue = { ...DEFAULT_CATALOGUE, trialCrmLeads: 2 };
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
// a pass covers the event days (event time zone, default Europe/Berlin), so the events run now
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
const START = day(-1);
const END = day(3);
const datedWorkspace = async (name: string) => {
  const ws = await h.workspace(name);
  assert.equal(
    (
      await h.call("PATCH", `/api/events/${ws.eventId}`, {
        token: ws.ownerToken,
        body: { startsOn: START, endsOn: END },
      })
    ).status,
    200,
  );
  return ws;
};
const deliver = (
  ev: { body: string; signature: string },
  headers: Record<string, string> = {},
): Promise<{ status: number; json: any }> =>
  Promise.resolve(
    h.app.request("/api/billing/webhook", {
      method: "POST",
      headers: { "content-type": "application/json", "stripe-signature": ev.signature, ...headers },
      body: ev.body,
    }),
  ).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
const audits = async (ws: Ws, action: string) =>
  (await h.db.read(ws.tenantId, (q) => q.query("select count(*)::int as n from audit_log where action = $1", [action])))
    .rows[0].n as number;
const syncOf = async (ws: Ws, id: string) =>
  ((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json as any).sync;

async function buyPass(ws: Ws, plan = "event_m") {
  const co = await h.call("POST", "/api/billing/checkout", {
    token: ws.ownerToken,
    body: { plan, eventId: ws.eventId },
  });
  assert.equal(co.status, 201, co.text);
  assert.match(co.json.url, /^https:\/\/checkout\.stripe\.com\//);
  return co.json as { licenceId: string; sessionId: string };
}

// @relation(TST-043, REQ-F-091, scope=range_start)
describe("event pass: checkout -> webhook -> usable, expires at end + grace", () => {
  // @relation(REQ-F-091, scope=range_start)
  test("a paid checkout makes the pass usable at once; the pass ends 14 days after the event's last day", async () => {
    const ws = await datedWorkspace("PassCo");
    const { licenceId, sessionId } = await buyPass(ws);
    const before = (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json;
    assert.equal(before.licences.find((l: any) => l.id === licenceId).status, "pending");
    const t0 = Date.now();
    const r = await deliver(stripe.event("checkout.session.completed", stripe.paid(sessionId)));
    assert.deepEqual([r.status, r.json.outcome], [200, "activated"]);
    const ent = (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json;
    assert.equal(Date.now() - t0 < 5 * 60_000, true, "usable within 5 minutes");
    assert.deepEqual(
      [ent.licensed, ent.via, ent.licenceId, ent.staffLimit, ent.deviceLimit],
      [true, "event_pass", licenceId, 15, 15],
    );
    assert.equal(
      ent.validUntil,
      passValidUntil(END, 14, "Europe/Berlin"),
      "end date + 14 grace days, end of day in the event's time zone",
    );
    // amount and plan come from the configurable catalogue
    const lic = (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find(
      (l: any) => l.id === licenceId,
    );
    assert.deepEqual([lic.amountCents, lic.currency, lic.planKey, lic.usable], [89_000, "eur", "event_m", true]);
    // the customer and session calls carry stable idempotency keys
    assert.ok(
      stripe.calls.some((c) => c.path === "/v1/checkout/sessions" && c.idempotencyKey === `lc-checkout-${licenceId}`),
    );
    assert.equal(
      (
        await h.call("POST", "/api/billing/checkout", {
          token: ws.ownerToken,
          body: { plan: "event_s", eventId: ws.eventId },
        })
      ).status,
      409,
      "one active pass per event",
    );
  });
  // @relation(REQ-F-091, scope=range_end)

  test("webhooks are idempotent per event id and order tolerant", async () => {
    const ws = await datedWorkspace("IdemCo");
    const { licenceId, sessionId } = await buyPass(ws);
    const ev = stripe.event("checkout.session.completed", stripe.paid(sessionId));
    const results = await Promise.all([deliver(ev), deliver(ev), deliver(ev)]);
    assert.deepEqual(
      results.map((r) => r.status),
      [200, 200, 200],
    );
    assert.deepEqual(results.map((r) => r.json.outcome).sort(), ["activated", "duplicate", "duplicate"]);
    // a second, different event for the same session (Stripe can send async_payment_succeeded too)
    assert.equal(
      (await deliver(stripe.event("checkout.session.async_payment_succeeded", stripe.paid(sessionId)))).json.outcome,
      "already_active",
    );
    assert.equal(await audits(ws, "licence.activated"), 1);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select count(*)::int as n from stripe_event"))).rows[0].n,
      2,
    );
    assert.equal(
      (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find((l: any) => l.id === licenceId)
        .status,
      "active",
    );
  });

  test("unsigned, wrongly signed, stale, livemode and tampered events change nothing", async () => {
    const ws = await datedWorkspace("SigCo");
    const { licenceId, sessionId } = await buyPass(ws);
    const good = stripe.event("checkout.session.completed", stripe.paid(sessionId));
    assert.equal((await deliver({ body: good.body, signature: "" })).status, 400, "no signature");
    assert.equal(
      (await deliver({ body: good.body, signature: stripe.event("x", {}, { secret: "whsec_other" }).signature }))
        .status,
      400,
      "other secret",
    );
    assert.equal(
      (
        await deliver(
          stripe.event("checkout.session.completed", stripe.paid(sessionId), {
            t: Math.floor(Date.now() / 1000) - 3600,
          }),
        )
      ).status,
      400,
      "replayed after the 5 min tolerance",
    );
    assert.equal(
      (
        await deliver({
          body: good.body.replace('"amount_total":89000', '"amount_total":1'),
          signature: good.signature,
        })
      ).status,
      400,
      "body changed after signing",
    );
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", stripe.paid(sessionId), { livemode: true }))).status,
      400,
      "live event on a test key",
    );
    // signed, but the paid amount differs from the licence: never activates
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", { ...stripe.paid(sessionId), amount_total: 100 }))).json
        .outcome,
      "amount_mismatch",
    );
    // signed, unpaid (async payment pending): stays pending
    assert.equal(
      (
        await deliver(
          stripe.event("checkout.session.completed", { ...stripe.paid(sessionId), payment_status: "unpaid" }),
        )
      ).json.outcome,
      "awaiting_payment",
    );
    assert.equal(
      (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find((l: any) => l.id === licenceId)
        .status,
      "pending",
    );
    // another tenant's licence id under this tenant's metadata: not found under RLS
    const other = await datedWorkspace("OtherCo");
    const theirs = await buyPass(other);
    const cross = stripe.event("checkout.session.completed", {
      ...stripe.paid(sessionId),
      metadata: { tenant_id: ws.tenantId, licence_id: theirs.licenceId },
    });
    assert.equal(
      (await deliver(cross)).json.outcome,
      "unknown_licence",
      "RLS: tenant A's context cannot see B's licence",
    );
    assert.equal(
      (await h.call("GET", "/api/billing", { token: other.ownerToken })).json.licences.find(
        (l: any) => l.id === theirs.licenceId,
      ).status,
      "pending",
    );
    // no tenant at all: acknowledged, ignored
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", { id: "cs_x", metadata: {} }))).json.ignored,
      "no tenant",
    );
  });
});
// @relation(TST-043, REQ-F-091, scope=range_end)

describe("ADR-017 entitlements: capture is never lost; the CRM push waits for a pass after the trial", () => {
  test("trial allowance, waiting leads stay exportable, the purchase backfills them to the CRM", async () => {
    const ws = await datedWorkspace("GateCo");
    const leads = [0, 1, 2, 3].map((i) =>
      h.lead(ws.eventId, {
        contact: {
          firstName: "Gate",
          lastName: `L${i}`,
          email: `gate${i}-${randomUUID().slice(0, 6)}@gate.test`,
          company: "Gate AG",
        },
      }),
    );
    for (const l of leads)
      assert.equal(
        (await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status,
        200,
        "capture is accepted without a pass",
      );
    await h
      .until(
        async () =>
          (await Promise.all(leads.map((l) => syncOf(ws, l.id)))).filter((s) => s.status === "synced").length === 2,
      )
      .catch(async (e) => {
        console.log(JSON.stringify(await Promise.all(leads.map((l) => syncOf(ws, l.id)))));
        throw e;
      });
    await h.until(
      async () =>
        (await Promise.all(leads.map((l) => syncOf(ws, l.id)))).filter(
          (s) => s.status === "pending" && /event pass/.test(s.waiting ?? ""),
        ).length === 2,
    );
    const csv = await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken });
    for (const l of leads) assert.ok(csv.text.includes(l.contact.lastName), "every lead is stored and exportable");
    assert.deepEqual(
      (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json.licensed,
      false,
    );
    const { sessionId } = await buyPass(ws, "event_s");
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", stripe.paid(sessionId)))).json.outcome,
      "activated",
    );
    await h.until(
      async () => (await Promise.all(leads.map((l) => syncOf(ws, l.id)))).every((s) => s.status === "synced"),
      20_000,
    );
    const usage = (await h.call("GET", "/api/billing/usage", { token: ws.ownerToken })).json;
    assert.deepEqual([usage.totals["lead.captured"], usage.totals["crm.push"]], [4, 4], "ledger: 4 captured, 4 pushed");
    assert.equal(usage.byEvent["lead.captured"][ws.eventId], 4);
  });

  test("an expired pass (after end + grace) closes the gate again; the sweep marks it expired", async () => {
    const ws = await datedWorkspace("ExpCo");
    const { licenceId, sessionId } = await buyPass(ws);
    await deliver(stripe.event("checkout.session.completed", stripe.paid(sessionId)));
    for (const i of [0, 1]) {
      const l = h.lead(ws.eventId, {
        contact: { lastName: `E${i}`, email: `exp${i}-${randomUUID().slice(0, 6)}@exp.test` },
      });
      await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
      await h.until(async () => (await syncOf(ws, l.id)).status === "synced");
    }
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update licence set valid_until = now() - interval '1 day' where id = $1", [licenceId]),
    );
    const ent = (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json;
    assert.deepEqual(
      [ent.via, ent.trialLeft],
      ["trial", 2],
      "pass over; leads pushed under the pass did not use the trial",
    );
    const late = [0, 1, 2].map((i) =>
      h.lead(ws.eventId, { contact: { lastName: `Late${i}`, email: `late${i}-${randomUUID().slice(0, 6)}@exp.test` } }),
    );
    for (const l of late)
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    await h.until(async () => {
      const st = await Promise.all(late.map((l) => syncOf(ws, l.id)));
      return (
        st.filter((s) => s.status === "synced").length === 2 &&
        st.filter((s) => /event pass/.test(s.waiting ?? "")).length === 1
      );
    });
    assert.equal(
      (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json.licensed,
      false,
      "trial used up too",
    );
    assert.equal(
      (await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken })).json.licencesExpired,
      1,
    );
    assert.equal(
      (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find((l: any) => l.id === licenceId)
        .status,
      "expired",
    );
  });
});

// @relation(TST-044, REQ-F-092, scope=range_start)
describe("seat pool: reassignment is immediate and unlimited", () => {
  test("full pool: moving the seat from A to B lets B in and keeps A out, back and forth", async () => {
    const ws = await h.workspace("SeatCo");
    const co = await h.call("POST", "/api/billing/checkout", {
      token: ws.ownerToken,
      body: { plan: "seats", quantity: 1 },
    });
    assert.equal(co.status, 201, co.text);
    assert.equal(
      (await deliver(stripe.event("checkout.session.completed", stripe.paid(co.json.sessionId)))).json.outcome,
      "activated",
    );
    const emails = [`a-${randomUUID().slice(0, 6)}@seat.test`, `b-${randomUUID().slice(0, 6)}@seat.test`];
    const ids: string[] = [];
    for (const email of emails)
      ids.push(
        (await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role: "booth_staff" } })).json
          .userId,
      );
    const [A, B] = await Promise.all(emails.map((e) => h.login(e, false)));
    assert.equal((await syncTokenFor(h, A!)).status, 200, "A takes the free seat on login");
    const refused = await syncTokenFor(h, B!);
    assert.deepEqual([refused.status, refused.json.error], [402, "no_seat"], "pool full");
    const seat = `/api/billing/licences/${co.json.licenceId}/seats`;
    for (let round = 0; round < 3; round++) {
      const [from, to, fromTok, toTok] = round % 2 === 0 ? [ids[0], ids[1], A, B] : [ids[1], ids[0], B, A];
      assert.equal(
        (await h.call("PUT", `${seat}/${to}`, { token: ws.ownerToken })).status,
        409,
        "no seat free before the move",
      );
      assert.equal((await h.call("DELETE", `${seat}/${from}`, { token: ws.ownerToken })).status, 200);
      assert.equal((await h.call("PUT", `${seat}/${to}`, { token: ws.ownerToken })).status, 200);
      assert.equal((await syncTokenFor(h, toTok!)).status, 200, `round ${round}: the new holder logs in at once`);
      assert.equal((await syncTokenFor(h, fromTok!)).status, 402, `round ${round}: the previous holder cannot`);
    }
    assert.equal(await audits(ws, "seat.removed"), 3);
    // the pool shrinks/grows with the subscription quantity; deletion cancels it
    const sub = {
      id: "sub_x",
      object: "subscription",
      status: "active",
      customer: stripe.sessions.get(co.json.sessionId).customer,
      metadata: { tenant_id: ws.tenantId, licence_id: co.json.licenceId },
      items: { data: [{ quantity: 3, current_period_end: Math.floor(Date.now() / 1000) + 30 * 86400 }] },
    };
    assert.equal((await deliver(stripe.event("customer.subscription.updated", sub))).json.outcome, "active");
    assert.equal(
      (await h.call("GET", "/api/billing", { token: ws.ownerToken })).json.licences.find(
        (l: any) => l.id === co.json.licenceId,
      ).seats,
      3,
    );
    assert.equal((await syncTokenFor(h, A!)).status, 200, "a bigger pool seats both");
    assert.equal(
      (await deliver(stripe.event("customer.subscription.deleted", { ...sub, status: "canceled" }))).json.outcome,
      "cancelled",
    );
    assert.equal((await syncTokenFor(h, B!)).status, 200, "no usable pool: no seat check (capture never blocked)");
  });
});
// @relation(TST-044, REQ-F-092, scope=range_end)

describe("SPEC-22 invoices, portal, refunds, permissions, unconfigured billing", () => {
  test("invoice webhooks and the refresh store Stripe-hosted links only; portal link; refund closes the pass", async () => {
    const ws = await datedWorkspace("InvCo");
    const { licenceId, sessionId } = await buyPass(ws);
    const session = stripe.paid(sessionId);
    await deliver(stripe.event("checkout.session.completed", session));
    const meta = { tenant_id: ws.tenantId, licence_id: licenceId };
    const inv = stripe.addInvoice(session.customer, meta);
    assert.equal((await deliver(stripe.event("invoice.paid", inv))).json.outcome, "invoice_recorded");
    stripe.addInvoice(session.customer, meta, { hosted_invoice_url: "https://evil.example/phish", number: "LC-EVIL" });
    const list = (await h.call("GET", "/api/billing/invoices", { token: ws.ownerToken })).json as any[];
    assert.equal(list.length, 2);
    assert.equal(list.find((i) => i.id === inv.id).hostedInvoiceUrl, "https://invoice.stripe.com/i/test");
    assert.equal(list.find((i) => i.number === "LC-EVIL").hostedInvoiceUrl, null, "non-Stripe links are dropped");
    const portal = await h.call("POST", "/api/billing/portal", { token: ws.ownerToken });
    assert.match(portal.json.url, /^https:\/\/billing\.stripe\.com\//);
    const charge = {
      id: "ch_1",
      object: "charge",
      refunded: true,
      payment_intent: session.payment_intent,
      customer: session.customer,
      metadata: {},
    };
    assert.equal(
      (await deliver(stripe.event("charge.refunded", charge))).json.outcome,
      "refunded",
      "tenant found through the customer's metadata",
    );
    assert.equal(
      (await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: ws.deviceKey })).json.via,
      "trial",
    );
  });

  test("role gates: managers read, only owner/admin buy; booth staff see nothing; device keys read entitlements", async () => {
    const ws = await datedWorkspace("RoleCo");
    const mgr = `m-${randomUUID().slice(0, 6)}@role.test`;
    const staff = `s-${randomUUID().slice(0, 6)}@role.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: mgr, role: "event_manager", eventScopes: [ws.eventId] },
    });
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
    });
    const M = await h.login(mgr, false);
    const S = await h.login(staff, false);
    assert.equal((await h.call("GET", "/api/billing", { token: M })).status, 200);
    assert.equal(
      (await h.call("POST", "/api/billing/checkout", { token: M, body: { plan: "event_s", eventId: ws.eventId } }))
        .status,
      403,
    );
    assert.equal((await h.call("GET", "/api/billing/invoices", { token: M })).status, 403);
    assert.equal((await h.call("GET", "/api/billing", { token: S })).status, 403);
    assert.equal((await h.call("GET", `/api/entitlements?event=${ws.eventId}`, { token: S })).status, 200);
    assert.equal(
      (
        await h.call("POST", "/api/billing/checkout", {
          token: await h.login(ws.ownerEmail, false),
          body: { plan: "event_s", eventId: ws.eventId },
        })
      ).json.error,
      "mfa_required",
    );
    assert.equal(
      (
        await h.call("POST", "/api/billing/checkout", {
          token: ws.ownerToken,
          body: { plan: "nope", eventId: ws.eventId },
        })
      ).status,
      400,
    );
  });

  test("without STRIPE_SECRET_KEY checkout and portal answer 503 and entitlements still work", async () => {
    const ws = await datedWorkspace("NoStripe");
    const bare = createApp({
      db: h.db,
      jobs: h.jobs,
      crm: h.crm,
      extractor: {
        extract: async () => {
          throw new Error("unused");
        },
      } as any,
      auth: [h.dev],
      devAuth: h.dev,
      mode: {},
      serveWeb: false,
      keys: TEST_KEYS,
      edition: "hosted",
    });
    const call = (m: string, p: string, body?: unknown) =>
      bare.request(p, {
        method: m,
        headers: { authorization: `Bearer ${ws.ownerToken}`, "content-type": "application/json" },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    assert.equal((await call("POST", "/api/billing/checkout", { plan: "event_s", eventId: ws.eventId })).status, 503);
    assert.equal((await call("POST", "/api/billing/portal")).status, 503);
    assert.equal((await call("GET", `/api/entitlements?event=${ws.eventId}`)).status, 200);
    assert.equal((await bare.request("/api/billing/webhook", { method: "POST", body: "{}" })).status, 503);
  });
});
