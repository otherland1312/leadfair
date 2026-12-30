// @relation(TST-042, REQ-F-090, REQ-F-091, scope=file)
// SPEC-22 unit tests: webhook signature scheme, form encoding, routing metadata, key mode guard,
// catalogue validation (no add-on SKU), pass validity, usage
// rollups (property: rollup sums equal the ledger), concurrent-device peaks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { formEncode, routingOf, signWebhook, StripeClient, verifyWebhook } from "./stripe.ts";
import { Catalogue, DEFAULT_CATALOGUE, INCLUDED_FEATURES, loadCatalogue, priceOf } from "./plans.ts";
import { daysBetween, isTimeZone, passValidUntil, usable } from "./entitlements.ts";
import { devicePeaks, rollup, type LedgerRow } from "./usage.ts";

const SECRET = "whsec_unit";
const body = JSON.stringify({
  id: "evt_1",
  type: "checkout.session.completed",
  livemode: false,
  created: 1,
  data: { object: { id: "cs_1" } },
});

test("SPEC-22 webhook signature: valid, multiple v1, tampered, wrong secret, stale, malformed", () => {
  const now = 1_800_000_000;
  const sig = signWebhook(body, SECRET, now);
  assert.equal(verifyWebhook(body, sig, SECRET, { nowSec: now }).ok, true);
  assert.equal(
    verifyWebhook(body, `${sig},v1=${"0".repeat(64)}`, SECRET, { nowSec: now }).ok,
    true,
    "secret rotation: any v1 may match",
  );
  assert.deepEqual(verifyWebhook(body.replace("cs_1", "cs_2"), sig, SECRET, { nowSec: now }), {
    ok: false,
    reason: "signature mismatch",
  });
  assert.deepEqual(verifyWebhook(body, sig, "whsec_other", { nowSec: now }), {
    ok: false,
    reason: "signature mismatch",
  });
  assert.deepEqual(verifyWebhook(body, sig, SECRET, { nowSec: now + 301 }), {
    ok: false,
    reason: "timestamp outside the tolerance",
  });
  assert.deepEqual(verifyWebhook(body, undefined, SECRET), { ok: false, reason: "missing signature header" });
  assert.deepEqual(verifyWebhook(body, "t=abc,v1=zz", SECRET), { ok: false, reason: "malformed signature header" });
  assert.deepEqual(
    verifyWebhook(body, `t=${now},v0=${"a".repeat(64)}`, SECRET, { nowSec: now }),
    { ok: false, reason: "malformed signature header" },
    "only v1 counts",
  );
  const notEvent = JSON.stringify({ hello: 1 });
  assert.deepEqual(verifyWebhook(notEvent, signWebhook(notEvent, SECRET, now), SECRET, { nowSec: now }), {
    ok: false,
    reason: "not a Stripe event",
  });
});

test("SPEC-22 Stripe form encoding: nested objects and arrays, undefined dropped, values escaped", () => {
  assert.equal(
    formEncode({ a: 1, b: { c: "x y", d: undefined }, e: [{ f: "&" }], g: true }),
    "a=1&b%5Bc%5D=x%20y&e%5B0%5D%5Bf%5D=%26&g=true",
  );
});

test("SPEC-22 routing metadata: session, subscription invoice (basil parent + legacy), empty invoice metadata", () => {
  assert.deepEqual(routingOf({ metadata: { tenant_id: "t", licence_id: "l" } }), { tenantId: "t", licenceId: "l" });
  assert.deepEqual(routingOf({ metadata: {}, parent: { subscription_details: { metadata: { tenant_id: "t2" } } } }), {
    tenantId: "t2",
  });
  assert.deepEqual(
    routingOf({ metadata: {}, subscription_details: { metadata: { tenant_id: "t3", licence_id: "l3" } } }),
    { tenantId: "t3", licenceId: "l3" },
  );
  assert.deepEqual(routingOf({ metadata: {} }), {});
});

test("SPEC-22 live keys are refused outside production; malformed keys refused", () => {
  assert.throws(() => new StripeClient({ secretKey: "sk_live_abc" }), /live Stripe keys are refused/);
  assert.throws(() => new StripeClient({ secretKey: "pk_test_abc" }), /unexpected format/);
  assert.equal(new StripeClient({ secretKey: "sk_test_abc" }).testMode, true);
});

// @relation(TST-042, REQ-F-090, scope=range_start)
test("catalogue: every plan includes every feature; no add-on SKU exists; invalid catalogues are refused", () => {
  const c = Catalogue.parse(DEFAULT_CATALOGUE);
  for (const [key, p] of Object.entries(c.plans)) {
    const fields = Object.keys(p).sort();
    const allowed =
      p.kind === "event_pass"
        ? ["amountCents", "deviceLimit", "graceDays", "kind", "leadInDays", "maxEventDays", "name", "staffLimit"]
        : ["amountCentsPerUnit", "interval", "kind", "maxUnits", "name"];
    assert.deepEqual(fields, allowed, `${key}: capacity and price only, no feature switches`);
  }
  assert.ok(
    ["crm_connector", "api", "webhooks", "dedupe", "scoring", "follow_up"].every((f) =>
      (INCLUDED_FEATURES as readonly string[]).includes(f),
    ),
  );
  assert.equal(
    Catalogue.safeParse({ ...DEFAULT_CATALOGUE, plans: { x: { ...DEFAULT_CATALOGUE.plans.event_s, addOnApi: 100 } } })
      .success,
    false,
    "an add-on field is rejected by the schema",
  );
  assert.equal(
    Catalogue.safeParse({ ...DEFAULT_CATALOGUE, plans: { seats: DEFAULT_CATALOGUE.plans.seats } }).success,
    false,
    "the event pass is required",
  );
  assert.throws(
    () => loadCatalogue({ BILLING_CATALOGUE: JSON.stringify({ currency: "EUR" }) }),
    /BILLING_CATALOGUE is invalid/,
  );
  const custom = loadCatalogue({
    BILLING_CATALOGUE: JSON.stringify({
      ...DEFAULT_CATALOGUE,
      plans: { only: { ...DEFAULT_CATALOGUE.plans.event_s, amountCents: 12_300 } },
    }),
  });
  assert.equal(priceOf(custom.plans.only!), 12_300, "prices are configuration");
  assert.equal(priceOf(DEFAULT_CATALOGUE.plans.seats!, 7), 7 * 2_900);
});
// @relation(TST-042, REQ-F-090, scope=range_end)

// @relation(TST-043, REQ-F-091, scope=range_start)
test("the pass expires at the end of the event's last day + grace days (UTC)", () => {
  assert.equal(passValidUntil("2027-04-16", 14), "2027-04-30T23:59:59.999Z");
  assert.equal(passValidUntil("2027-12-31", 1), "2028-01-01T23:59:59.999Z");
  assert.equal(passValidUntil("2027-02-28", 0), "2027-02-28T23:59:59.999Z");
  const now = Date.parse("2027-05-01T00:00:00Z");
  assert.equal(usable({ status: "active", validUntil: "2027-04-30T23:59:59.999Z" }, now), false);
  assert.equal(usable({ status: "past_due", validUntil: null }, now), true, "Stripe retry window");
  assert.equal(usable({ status: "pending", validUntil: null }, now), false);
  assert.equal(usable({ status: "disputed", validUntil: null }, now), false, "a disputed licence is not usable");
});
// @relation(TST-043, REQ-F-091, scope=range_end)

test("the pass ends at the end of the last day in the event's time zone (DST-aware)", () => {
  assert.equal(passValidUntil("2027-04-16", 14, "Europe/Berlin"), "2027-04-30T21:59:59.999Z", "CEST, UTC+2");
  assert.equal(passValidUntil("2027-01-16", 0, "Europe/Berlin"), "2027-01-16T22:59:59.999Z", "CET, UTC+1");
  assert.equal(
    passValidUntil("2027-03-27", 0, "Europe/Berlin"),
    "2027-03-27T22:59:59.999Z",
    "the day before the DST switch",
  );
  assert.equal(
    passValidUntil("2027-04-16", 0, "America/Los_Angeles"),
    "2027-04-17T06:59:59.999Z",
    "a US event does not end mid-afternoon",
  );
  assert.equal(daysBetween("2027-04-12", "2027-04-18"), 7);
  assert.equal(
    isTimeZone("Europe/Berlin") && isTimeZone("UTC") && !isTimeZone("Mars/Base") && !isTimeZone("x'; drop"),
    true,
  );
  assert.equal(
    Catalogue.parse({
      ...DEFAULT_CATALOGUE,
      plans: {
        e: {
          kind: "event_pass",
          name: { en: "E", de: "E" },
          amountCents: 1,
          staffLimit: 1,
          deviceLimit: 1,
          graceDays: 1,
        },
      },
    }).plans.e!.kind === "event_pass" &&
      (
        Catalogue.parse({
          ...DEFAULT_CATALOGUE,
          plans: {
            e: {
              kind: "event_pass",
              name: { en: "E", de: "E" },
              amountCents: 1,
              staffLimit: 1,
              deviceLimit: 1,
              graceDays: 1,
            },
          },
        }).plans.e as { maxEventDays: number }
      ).maxEventDays,
    7,
    "older catalogues get the 7-day default",
  );
});

test("SPEC-22 property: rollup totals, per-event and per-day sums all equal the ledger sum per meter", () => {
  let seed = 42;
  const rnd = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
  for (let run = 0; run < 200; run++) {
    const rows: LedgerRow[] = Array.from({ length: Math.floor(rnd() * 60) }, () => ({
      meter: ["lead.captured", "crm.push", "email.sent"][Math.floor(rnd() * 3)]!,
      quantity: 1 + Math.floor(rnd() * 5),
      eventId: rnd() < 0.2 ? null : `ev${Math.floor(rnd() * 4)}`,
      occurredAt: new Date(Date.UTC(2027, 3, 1 + Math.floor(rnd() * 20), Math.floor(rnd() * 24))).toISOString(),
    }));
    const r = rollup(rows);
    for (const m of new Set(rows.map((x) => x.meter))) {
      const sum = rows.filter((x) => x.meter === m).reduce((a, x) => a + x.quantity, 0);
      assert.equal(r.totals[m], sum);
      assert.equal(
        Object.values(r.byEvent[m]!).reduce((a, b) => a + b, 0),
        sum,
      );
      assert.equal(
        Object.values(r.byDay[m]!).reduce((a, b) => a + b, 0),
        sum,
      );
    }
  }
});

test("SPEC-22 concurrent-device meter: max distinct devices per event-day (earliest day on ties)", () => {
  const p = devicePeaks([
    { eventId: "e1", day: "2027-04-12", deviceId: "a" },
    { eventId: "e1", day: "2027-04-12", deviceId: "a" },
    { eventId: "e1", day: "2027-04-12", deviceId: "b" },
    { eventId: "e1", day: "2027-04-13", deviceId: "a" },
    { eventId: "e1", day: "2027-04-13", deviceId: "b" },
    { eventId: "e1", day: "2027-04-14", deviceId: "c" },
    { eventId: "e2", day: "2027-04-12", deviceId: "z" },
  ]);
  assert.deepEqual(p, { e1: { peak: 2, day: "2027-04-12" }, e2: { peak: 1, day: "2027-04-12" } });
});
