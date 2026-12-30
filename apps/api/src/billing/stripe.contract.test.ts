// @relation(REQ-F-091, REQ-F-092, scope=file)
// Stripe contract (ARCHITECTURE §8 billing exit evidence, SPEC-22 test hook "contract test with the Stripe
// test mode"). Every call the billing module makes, checked against Stripe's API definition:
//   STRIPE_CONTRACT_MODE=replay (default, no network): requests must equal the recorded ones, the
//                         recorded responses are parsed by the client
//   STRIPE_CONTRACT_MODE=record: run against STRIPE_API_BASE (stripe-mock, which validates every
//                         request against Stripe's OpenAPI spec) and rewrite the fixture
//   STRIPE_CONTRACT_MODE=live: against api.stripe.com with STRIPE_SECRET_KEY=sk_test_... (pending:
//                         no test-mode key exists yet, so these cases are skipped and reported)
// checkout -> pass, seat pool subscription.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StripeClient, StripeError, type Fetch } from "./stripe.ts";

const MODE = (process.env.STRIPE_CONTRACT_MODE ?? "replay") as "replay" | "record" | "live";
const FIXTURE = join(import.meta.dirname, "fixtures", "stripe-contract.json");
const TENANT = "11111111-1111-4111-8111-111111111111";
const LICENCE = "22222222-2222-4222-8222-222222222222";

interface Interaction {
  name: string;
  request: {
    method: string;
    path: string;
    form: Record<string, string>;
    idempotencyKey: string | null;
    stripeVersion: string | null;
  };
  response: { status: number; body: unknown };
}

const parseForm = (s: string) => Object.fromEntries([...new URLSearchParams(s)].sort(([a], [b]) => a.localeCompare(b)));

function harness() {
  const recorded: Interaction[] = MODE === "replay" ? JSON.parse(readFileSync(FIXTURE, "utf8")).interactions : [];
  const log: Interaction[] = [];
  let current = "";
  const real: Fetch = (u, i) => fetch(u, i);
  const fetchFn: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    const h = new Headers(init.headers);
    const request = {
      method: init.method ?? "GET",
      path: u.pathname,
      form: parseForm(init.method === "POST" ? String(init.body ?? "") : u.search.slice(1)),
      idempotencyKey: h.get("idempotency-key"),
      stripeVersion: h.get("stripe-version"),
    };
    if (MODE === "replay") {
      const rec = recorded.find((r) => r.name === current);
      assert.ok(rec, `no recorded interaction "${current}" (run STRIPE_CONTRACT_MODE=record against stripe-mock)`);
      assert.deepEqual(
        request,
        rec!.request,
        `${current}: the request drifted from the recorded (Stripe-validated) one`,
      );
      return new Response(JSON.stringify(rec!.response.body), {
        status: rec!.response.status,
        headers: { "content-type": "application/json" },
      });
    }
    const res = await real(url, init);
    const body = await res.clone().json();
    log.push({ name: current, request, response: { status: res.status, body } });
    return res;
  };
  const base = MODE === "live" ? "https://api.stripe.com" : (process.env.STRIPE_API_BASE ?? "http://localhost:12111");
  const key = MODE === "live" ? (process.env.STRIPE_SECRET_KEY ?? "") : "sk_test_123";
  const client = /^sk_test_/.test(key) ? new StripeClient({ secretKey: key, apiBase: base, fetch: fetchFn }) : null;
  return { client, step: (n: string) => (current = n), log };
}

const pending = MODE === "live" && !/^sk_test_/.test(process.env.STRIPE_SECRET_KEY ?? "");
const h = harness();
const opts = pending
  ? { skip: "pending: live Stripe test-mode run needs STRIPE_SECRET_KEY=sk_test_... (none exists yet)" }
  : {};

test(
  "SPEC-22 Stripe contract: customer, checkout (event pass + seat pool), portal, invoices, errors",
  opts,
  async () => {
    const s = h.client!;
    h.step("customer.create");
    const cus = await s.createCustomer({ tenantId: TENANT, name: "Contract GmbH" });
    assert.match(cus.id, /^cus_/);

    h.step("checkout.payment");
    const pass = await s.createCheckoutSession({
      mode: "payment",
      customer: cus.id,
      licenceId: LICENCE,
      tenantId: TENANT,
      productName: "Event pass M",
      unitAmount: 89_000,
      quantity: 1,
      currency: "eur",
      successUrl: "https://app.leadfair.test/console/billing?checkout=success",
      cancelUrl: "https://app.leadfair.test/console/billing?checkout=cancelled",
      locale: "de",
    });
    assert.match(pass.id, /^cs_/);
    assert.equal(typeof pass.url === "string" || pass.url === null, true);

    h.step("checkout.subscription");
    const pool = await s.createCheckoutSession({
      mode: "subscription",
      customer: cus.id,
      licenceId: LICENCE,
      tenantId: TENANT,
      productName: "Seat pool",
      unitAmount: 2_900,
      quantity: 12,
      currency: "eur",
      successUrl: "https://app.leadfair.test/console/billing?checkout=success",
      cancelUrl: "https://app.leadfair.test/console/billing?checkout=cancelled",
    });
    assert.match(pool.id, /^cs_/);

    h.step("portal.create");
    const portal = await s.createPortalSession({
      customer: cus.id,
      returnUrl: "https://app.leadfair.test/console/billing",
    });
    assert.match(portal.url, /^https:\/\//);

    h.step("invoices.list");
    const inv = await s.listInvoices(cus.id);
    assert.ok(Array.isArray(inv.data));
    for (const i of inv.data) assert.match(i.id, /^in_/);

    h.step("customer.get");
    const got = await s.getCustomer(cus.id);
    assert.match(got.id, /^cus_/);

    // retrieve the session and the subscription; refund a duplicate payment
    h.step("checkout.retrieve");
    const again = await s.getCheckoutSession(pass.id);
    assert.match(again.id, /^cs_/);

    h.step("subscription.get");
    const sub = await s.getSubscription("sub_contract1");
    assert.match(sub.id, /^sub_/);

    h.step("refund.create");
    const re = await s.createRefund({ paymentIntent: "pi_contract1", licenceId: LICENCE, tenantId: TENANT });
    assert.match(re.id, /^re_/);

    // a request Stripe's schema refuses: mapped to StripeError with Stripe's status, never a crash
    h.step("error.invalid_param");
    await assert.rejects(
      s.request("POST", "/v1/checkout/sessions", { mode: "not-a-mode", line_items: [{ quantity: 1 }] }),
      (e: unknown) => e instanceof StripeError && e.status === 400,
    );

    if (MODE === "record")
      writeFileSync(
        FIXTURE,
        JSON.stringify(
          {
            recordedAgainst: process.env.STRIPE_API_BASE ?? "http://localhost:12111",
            note: "stripe-mock validates every request against Stripe's OpenAPI spec",
            interactions: h.log,
          },
          null,
          1,
        ) + "\n",
      );
  },
);

test(
  "SPEC-22 Stripe contract: idempotency keys are stable per tenant (customer) and per licence (checkout)",
  opts,
  () => {
    if (MODE !== "replay") return;
    const fx: Interaction[] = JSON.parse(readFileSync(FIXTURE, "utf8")).interactions;
    assert.equal(fx.find((x) => x.name === "customer.create")!.request.idempotencyKey, `lc-customer-${TENANT}`);
    assert.equal(fx.find((x) => x.name === "checkout.payment")!.request.idempotencyKey, `lc-checkout-${LICENCE}`);
    assert.equal(
      fx.find((x) => x.name === "refund.create")!.request.idempotencyKey,
      `lc-refund-${LICENCE}`,
      "a retried refund job refunds once",
    );
    for (const x of fx) assert.equal(x.request.stripeVersion, "2025-08-27.basil", `${x.name}: pinned API version`);
    // the routing metadata that webhooks rely on is on the session, the payment intent and the invoice
    const pay = fx.find((x) => x.name === "checkout.payment")!.request.form;
    for (const k of [
      "metadata[tenant_id]",
      "payment_intent_data[metadata][tenant_id]",
      "invoice_creation[invoice_data][metadata][tenant_id]",
    ])
      assert.equal(pay[k], TENANT, k);
    assert.equal(
      fx.find((x) => x.name === "checkout.subscription")!.request.form["subscription_data[metadata][licence_id]"],
      LICENCE,
    );
  },
);
