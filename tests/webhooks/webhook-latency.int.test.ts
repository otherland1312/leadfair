// @relation(TST-087, REQ-NF-074, scope=file)
// Webhook latency with the real job runner (graphile-worker, real clock): first
// attempt p95 <= 10 s after the event, also while the subscriber is down; delivery after recovery.
// (The 2 h outage and the 24 h dead-letter run in virtual time: tests/chaos/webhook-chaos.int.test.ts.)
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { Receiver } from "../helpers/webhooks.ts";

const EVENTS = Number(process.env.WEBHOOK_LATENCY_EVENTS ?? 150);
// @relation(REQ-NF-012, scope=range_start)
const RATE = 25; // events per second (burst profile scale)
// @relation(REQ-NF-012, scope=range_end)
let h: Harness;
let rx: Receiver;

before(async () => {
  // single-tenant load test: lift the per-tenant fair share to the whole pool, like the CRM latency load test
  h = await harness({
    concurrency: 4,
    poolMax: 8,
    perTenantMax: 8,
    webhooks: { retry: { baseMs: 500, factor: 2, capMs: 2_000 } },
  });
  rx = await new Receiver().start();
});
after(async () => {
  await rx?.stop();
  await h?.stop();
});

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)]!;

// @relation(TST-087, REQ-NF-074, scope=range_start)
test(`${EVENTS} events at ${RATE}/s, subscriber down for the first 3 s: first attempt p95 <= 10 s, all delivered after recovery`, async () => {
  const ws = await h.workspace("WhLatency");
  const s = await h.call("POST", "/v1/webhooks", {
    token: ws.ownerToken,
    body: { url: rx.url, eventTypes: ["lead.created"] },
  });
  assert.equal(s.status, 201, s.text);
  await rx.down();
  setTimeout(() => void rx.up({ kind: "ok" }), 3_000);
  const t0 = Date.now();
  const sends: Promise<unknown>[] = [];
  for (let i = 0; i < EVENTS; i++) {
    const wait = t0 + (i * 1000) / RATE - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    sends.push(
      h
        .call("POST", "/v1/leads", {
          token: ws.deviceKey,
          body: { eventId: ws.eventId, contact: { lastName: `Lat${i}` } },
          headers: { "idempotency-key": randomUUID() },
        })
        .then((r) => assert.equal(r.status, 201, r.text)),
    );
  }
  await Promise.all(sends);
  await h.until(() => new Set(rx.received.filter((x) => x.answered === 200).map((x) => x.id)).size === EVENTS, 60_000);
  // the receiver records a request before the deliverer commits its result: wait for the log to settle
  // (with the per-tenant fair share the last record() transactions may queue briefly)
  const read = async () =>
    (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select d.first_attempt_at, d.delivered_at, d.attempts, o.created_at from webhook_delivery d join outbox_event o on o.tenant_id = d.tenant_id and o.id = d.outbox_id",
        ),
      )
    ).rows;
  const rows =
    (await h
      .until(async () => {
        const r = await read();
        return r.length === EVENTS && r.every((x) => x.delivered_at) ? r : null;
      }, 15_000)
      .catch(() => null)) ?? (await read());
  assert.equal(rows.length, EVENTS);
  const first = rows.map((r) => new Date(r.first_attempt_at).getTime() - new Date(r.created_at).getTime());
  const delivered = rows.map((r) => new Date(r.delivered_at).getTime() - new Date(r.created_at).getTime());
  const retried = rows.filter((r) => r.attempts > 1).length;
  const out = {
    events: EVENTS,
    firstAttemptP50Ms: pct(first, 0.5),
    firstAttemptP95Ms: pct(first, 0.95),
    firstAttemptMaxMs: Math.max(...first),
    deliveredP95Ms: pct(delivered, 0.95),
    retried,
  };
  console.log(JSON.stringify(out));
  assert.ok(out.firstAttemptP95Ms <= 10_000, `first attempt p95 ${out.firstAttemptP95Ms} ms`);
  assert.ok(retried > 0, "some events met the outage and were retried");
  assert.ok(
    rows.every((r) => r.delivered_at),
    "all delivered after recovery",
  );
});
// @relation(TST-087, REQ-NF-074, scope=range_end)
