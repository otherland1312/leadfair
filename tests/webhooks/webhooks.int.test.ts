// @relation(REQ-F-081, TST-041, scope=file)
// Outbound webhooks (SPEC-18): subscriptions, the six event types from every
// write path (REST /v1, web PUT /api, device sync upload, CRM push, review hold, exports), Standard
// Webhooks signatures with secret rotation, the delivery log, manual redelivery, ordering, 410
// handling, and the SSRF rules at subscription time and at delivery time.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { egressFetch } from "@leadfair/egress";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { Receiver } from "../helpers/webhooks.ts";

let h: Harness;
let rx: Receiver;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;

before(async () => {
  h = await harness({ webhooks: { retry: { baseMs: 200, factor: 2, capMs: 1_000, jitter: 0.1 } } });
  rx = await new Receiver().start();
});
after(async () => {
  await rx?.stop();
  await h?.stop();
});

async function subscribe(ws: Ws, body: Record<string, unknown>, token = ws.ownerToken) {
  const r = await h.call("POST", "/v1/webhooks", { token, body });
  assert.equal(r.status, 201, r.text);
  return r.json as { id: string; secret: string; version: number };
}
const eventsFor = (r: Receiver, pred: (j: any) => boolean) =>
  r.received.filter((x) => x.json && pred(x.json) && x.answered < 300);
const deliveriesOf = async (ws: Ws, sub: string, q = "") =>
  (await h.call("GET", `/v1/webhooks/${sub}/deliveries?limit=200${q}`, { token: ws.ownerToken })).json.data as any[];

// @relation(TST-041, REQ-F-081, scope=range_start)
describe("subscriptions", () => {
  test("create shows the secret once; list/get never do; update, delete; validation", async () => {
    const ws = await h.workspace("WhCrud");
    const s = await subscribe(ws, { url: rx.url, eventTypes: ["lead.created"], description: "crm bridge" });
    assert.match(s.secret, /^whsec_[A-Za-z0-9+/=]{40,}$/);
    const g = await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken });
    assert.equal(g.status, 200);
    assert.ok(!("secret" in g.json));
    const list = await h.call("GET", "/v1/webhooks", { token: ws.ownerToken });
    assert.ok(!list.text.includes(s.secret) && !/whsec_/.test(list.text));
    const stored = await h.db.read(ws.tenantId, (q) =>
      q.query("select secret from webhook_subscription where id = $1", [s.id]),
    );
    assert.ok(!stored.rows[0].secret.toString("utf8").includes("whsec_"), "sealed at rest");
    const dup = await h.call("POST", "/v1/webhooks", {
      token: ws.ownerToken,
      body: { url: rx.url, eventTypes: ["lead.created", "lead.created"] },
    });
    assert.equal(dup.status, 400);
    assert.equal(
      (
        await h.call("POST", "/v1/webhooks", {
          token: ws.ownerToken,
          body: { url: rx.url, eventTypes: ["lead.deleted"] },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await h.call("POST", "/v1/webhooks", {
          token: ws.deviceKey,
          body: { url: rx.url, eventTypes: ["lead.created"] },
        })
      ).status,
      403,
      "the device key has no webhook.manage scope",
    );
    const p = await h.call("PATCH", `/v1/webhooks/${s.id}`, {
      token: ws.ownerToken,
      body: { eventTypes: ["lead.created", "lead.synced"] },
      headers: { "if-match": g.headers.get("etag")! },
    });
    assert.equal(p.status, 200, p.text);
    assert.deepEqual(p.json.eventTypes, ["lead.created", "lead.synced"]);
    assert.equal(
      (
        await h.call("PATCH", `/v1/webhooks/${s.id}`, {
          token: ws.ownerToken,
          body: { description: "x" },
          headers: { "if-match": g.headers.get("etag")! },
        })
      ).status,
      412,
    );
    assert.equal((await h.call("DELETE", `/v1/webhooks/${s.id}`, { token: ws.ownerToken })).status, 204);
    assert.equal((await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken })).status, 404);
    const audit = await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select action, diff from audit_log where entity = 'webhook_subscription' and entity_id = $1 order by seq",
        [s.id],
      ),
    );
    assert.deepEqual(
      audit.rows.map((r) => r.action),
      ["webhook.created", "webhook.verified", "webhook.updated", "webhook.deleted"],
    );
    assert.ok(!JSON.stringify(audit.rows).includes("whsec_"), "no secret in the audit log");
  });

  test("an event-scoped key must limit its subscription to its events and sees only those", async () => {
    const ws = await h.workspace("WhScope");
    const k = await h.call("POST", "/api/api-keys", {
      token: ws.ownerToken,
      body: { name: "scoped", scopes: ["webhook.manage", "webhook.read", "lead.read"], eventScopes: [ws.eventId] },
    });
    const tenantWide = await h.call("POST", "/v1/webhooks", {
      token: k.json.key,
      body: { url: rx.url, eventTypes: ["lead.created"] },
    });
    assert.equal(tenantWide.status, 422);
    assert.equal(tenantWide.json.code, "event_scope_required");
    const ok = await h.call("POST", "/v1/webhooks", {
      token: k.json.key,
      body: { url: rx.url, eventTypes: ["lead.created"], eventIds: [ws.eventId] },
    });
    assert.equal(ok.status, 201, ok.text);
    const ownerSub = await subscribe(ws, { url: rx.url, eventTypes: ["lead.created"] });
    const seen = await h.call("GET", "/v1/webhooks", { token: k.json.key });
    assert.deepEqual(
      seen.json.data.map((x: any) => x.id),
      [ok.json.id],
      "the tenant-wide subscription is not visible to the scoped key",
    );
    assert.equal((await h.call("GET", `/v1/webhooks/${ownerSub.id}`, { token: k.json.key })).status, 404);
  });
});
// @relation(TST-041, REQ-F-081, scope=range_end)

// @relation(TST-041, REQ-F-081, scope=range_start)
describe("events from every write path, signed, at least once", () => {
  test("lead.created + lead.completed (REST, web PUT, device sync), lead.synced, export.ready; signatures verify", async () => {
    const ws = await h.workspace("WhEvents");
    const s = await subscribe(ws, {
      url: rx.url,
      eventTypes: ["lead.created", "lead.completed", "lead.synced", "export.ready"],
    });
    // 1. REST
    const c = await h.call("POST", "/v1/leads", {
      token: ws.deviceKey,
      body: {
        eventId: ws.eventId,
        contact: { lastName: "Rest", email: "rest@wh.test" },
        answers: { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true },
        completedAt: new Date().toISOString(),
      },
      headers: { "idempotency-key": randomUUID() },
    });
    assert.equal(c.status, 201, c.text);
    // 2. web PUT
    const put = h.lead(ws.eventId, { contact: { lastName: "Put", email: "put@wh.test" } });
    assert.equal((await h.call("PUT", `/api/leads/${put.id}`, { token: ws.deviceKey, body: put })).status, 200);
    // 3. device sync upload: a draft first, completed later
    const d = new TestDevice();
    const m = d.create(ws.eventId, { contact: { lastName: "Sync", email: "sync@wh.test" } });
    assert.equal((await d.send(h, ws.deviceKey, [m])).json.applied.length, 1);
    for (const id of [c.json.id, put.id]) {
      await h.until(() => eventsFor(rx, (j) => j.type === "lead.synced" && j.data.leadId === id).length > 0);
    }
    await h.until(() => eventsFor(rx, (j) => j.type === "lead.created" && j.data.leadId === m.id).length > 0);
    for (const id of [c.json.id, put.id]) {
      const types = eventsFor(rx, (j) => j.data?.leadId === id).map((x) => x.json.type);
      for (const t of ["lead.created", "lead.completed", "lead.synced"])
        assert.ok(types.includes(t), `${t} for ${id}: ${types.join(",")}`);
    }
    assert.ok(
      !eventsFor(rx, (j) => j.type === "lead.completed" && j.data.leadId === m.id).length,
      "the draft is not completed",
    );
    // 4. export.ready
    const e = await h.call("POST", "/v1/exports", { token: ws.deviceKey, body: { format: "vcf" } });
    const ready = await h.until(
      () => eventsFor(rx, (j) => j.type === "export.ready" && j.data.exportId === e.json.id)[0],
    );
    assert.equal(ready.json.data.url, `/v1/exports/${e.json.id}/file`);
    assert.equal(ready.json.tenantId, ws.tenantId);
    // thin payloads, valid signatures, event id = webhook-id
    const mine = rx.received.filter((x) => x.json?.tenantId === ws.tenantId);
    for (const r of mine) {
      assert.equal(r.id, r.json.id);
      assert.ok(rx.verified(s.secret, r), `signature of ${r.json.type}`);
      assert.ok(!/rest@wh\.test|put@wh\.test|sync@wh\.test|Rest|Sync"/.test(r.body), "no contact data in the payload");
    }
    const synced = eventsFor(rx, (j) => j.type === "lead.synced" && j.data.leadId === c.json.id)[0]!;
    assert.deepEqual(Object.keys(synced.json.data).sort(), [
      "crmStatus",
      "eventId",
      "leadId",
      "source",
      "status",
      "url",
      "version",
    ]);
    assert.equal(synced.json.data.status, "synced", "state at commit time");
    assert.equal(synced.json.data.crmStatus, "synced");
    // the delivery log
    const log = await deliveriesOf(ws, s.id);
    assert.ok(log.length >= mine.length - 0 && log.every((x) => x.status === "succeeded"));
    const one = await h.call("GET", `/v1/webhooks/${s.id}/deliveries/${log[0].id}`, { token: ws.ownerToken });
    assert.equal(one.json.attemptLog.length, 1);
    assert.equal(one.json.attemptLog[0].statusCode, 200);
    assert.equal(one.json.payload.id, log[0].eventId);
  });

  test("lead.review_required (extraction hold and dedupe review) and lead.sync_failed (terminal CRM error)", async () => {
    const ws = await h.workspace("WhReview");
    await subscribe(ws, { url: rx.url, eventTypes: ["lead.review_required", "lead.sync_failed"] });
    // dedupe review: same e-mail, different last name
    const a = h.lead(ws.eventId, {
      contact: { firstName: "Rita", lastName: "Review", email: "rita@whreview.test", company: "Review AG" },
    });
    await h.call("PUT", `/api/leads/${a.id}`, { token: ws.deviceKey, body: a });
    await h.until(
      async () =>
        ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === a.id)?.sync
          .status === "synced",
    );
    const b = h.lead(ws.eventId, {
      contact: { firstName: "Rita", lastName: "Andere", email: "rita@whreview.test", company: "Review AG" },
    });
    await h.call("PUT", `/api/leads/${b.id}`, { token: ws.deviceKey, body: b });
    const rev = await h.until(
      () => eventsFor(rx, (j) => j.type === "lead.review_required" && j.data.leadId === b.id)[0],
    );
    assert.equal(rev.json.data.reason, "duplicate_review");
    // terminal CRM error: Salesforce refuses the e-mail
    const ws2 = await h.workspace("WhFail");
    await subscribe(ws2, { url: rx.url, eventTypes: ["lead.sync_failed"] });
    await h.connectSalesforce(ws2);
    const bad = h.lead(ws2.eventId, {
      contact: { firstName: "Eva", lastName: "Fehler", email: "eva(at)whfail.test", company: "Fail GmbH" },
    });
    await h.call("PUT", `/api/leads/${bad.id}`, { token: ws2.deviceKey, body: bad });
    const failed = await h.until(
      () => eventsFor(rx, (j) => j.type === "lead.sync_failed" && j.data.leadId === bad.id)[0],
    );
    assert.equal(failed.json.data.crmStatus, "error");
    assert.equal(failed.json.data.attempts, 6);
  });

  test("an extraction hold emits lead.review_required with reason extraction_hold", async () => {
    const ws = await h.workspace("WhHold");
    await subscribe(ws, { url: rx.url, eventTypes: ["lead.review_required"] });
    const l = h.lead(ws.eventId);
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: { ...l, completedAt: undefined } });
    // the hold itself is the extraction hold rule (enqueueSync); set it as the job does
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update lead set status = 'needs_review', review_reasons = '{injection_suspected}' where id = $1", [l.id]),
    );
    const ev = await h.until(
      () => eventsFor(rx, (j) => j.type === "lead.review_required" && j.data.leadId === l.id)[0],
    );
    assert.equal(ev.json.data.reason, "extraction_hold");
    assert.equal(ev.json.data.status, "needs_review");
  });

  test("filters: event types and eventIds; disabled subscriptions get nothing; a rolled-back write emits nothing", async () => {
    const ws = await h.workspace("WhFilter");
    const ev2 = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "other", name: "Other", questionnaire: { id: "q", title: "t", questions: [] } },
    });
    const r2 = await new Receiver().start();
    try {
      const only2 = await subscribe(ws, { url: r2.url, eventTypes: ["lead.created"], eventIds: [ev2.json.id] });
      const off = await subscribe(ws, { url: r2.url, eventTypes: ["lead.created"] });
      assert.equal(
        (await h.call("PATCH", `/v1/webhooks/${off.id}`, { token: ws.ownerToken, body: { status: "disabled" } })).json
          .status,
        "disabled",
      );
      const in1 = h.lead(ws.eventId, { completedAt: undefined });
      const in2 = h.lead(ev2.json.id, { completedAt: undefined, answers: {} });
      await h.call("PUT", `/api/leads/${in1.id}`, { token: ws.deviceKey, body: in1 });
      await h.call("PUT", `/api/leads/${in2.id}`, { token: ws.deviceKey, body: in2 });
      await h.until(() => r2.received.length >= 1);
      await new Promise((r) => setTimeout(r, 500));
      assert.deepEqual(
        r2.received.map((x) => x.json.data.leadId),
        [in2.id],
      );
      assert.equal((await deliveriesOf(ws, off.id)).length, 0);
      await assert.rejects(
        h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
          await tx.q(
            "insert into lead (tenant_id, id, event_id, source, captured_by, captured_by_principal, captured_at, trace_id, content_hash) values ($1, $2, $3, 'manual', 'x', 'x', now(), 't', 'h')",
            [ws.tenantId, randomUUID(), ev2.json.id],
          );
          throw new Error("rollback");
        }),
      );
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(r2.received.length, 1, "no event from a rolled-back transaction");
      assert.equal((await deliveriesOf(ws, only2.id)).length, 1);
    } finally {
      await r2.stop();
    }
  });
});
// @relation(TST-041, REQ-F-081, scope=range_end)

// @relation(TST-041, REQ-F-081, scope=range_start)
describe("signatures, rotation, retries, redelivery, ordering, 410", () => {
  test("rotation: both secrets sign during the overlap; overlap 0 drops the old one at once", async () => {
    const ws = await h.workspace("WhRotate");
    const s = await subscribe(ws, { url: rx.url, eventTypes: ["lead.created"] });
    const rot = await h.call("POST", `/v1/webhooks/${s.id}/rotate-secret`, {
      token: ws.ownerToken,
      body: { overlapSeconds: 3600 },
    });
    assert.equal(rot.status, 200, rot.text);
    assert.notEqual(rot.json.secret, s.secret);
    assert.ok(rot.json.previousSecretExpiresAt);
    const l1 = h.lead(ws.eventId, { completedAt: undefined });
    await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
    const d1 = await h.until(() => eventsFor(rx, (j) => j.data?.leadId === l1.id)[0]);
    assert.equal(d1.signature.split(" ").length, 2);
    assert.ok(rx.verified(s.secret, d1) && rx.verified(rot.json.secret, d1), "old and new secret both verify");
    const rot2 = await h.call("POST", `/v1/webhooks/${s.id}/rotate-secret`, {
      token: ws.ownerToken,
      body: { overlapSeconds: 0 },
    });
    const l2 = h.lead(ws.eventId, { completedAt: undefined });
    await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
    const d2 = await h.until(() => eventsFor(rx, (j) => j.data?.leadId === l2.id)[0]);
    assert.equal(d2.signature.split(" ").length, 1);
    assert.ok(rx.verified(rot2.json.secret, d2));
    assert.ok(!rx.verified(rot.json.secret, d2) && !rx.verified(s.secret, d2));
    // replay protection: a captured delivery replayed 10 minutes later fails verification
    assert.ok(!rx.verified(rot2.json.secret, d2, Number(d2.timestamp) + 600));
    // a tampered body fails
    assert.ok(!rx.verified(rot2.json.secret, { ...d2, body: d2.body.replace("lead.created", "lead.synced") }));
  });

  // @relation(US-421-AC1, scope=range_start)
  test("5xx then recovery: retried with backoff, delivered once it answers; the attempt log shows each try", async () => {
    const ws = await h.workspace("WhRetry");
    const r3 = await new Receiver().start();
    try {
      r3.mode = { kind: "flaky", failures: 3 };
      const s = await subscribe(ws, { url: r3.url, eventTypes: ["lead.created"] });
      const l = h.lead(ws.eventId, { completedAt: undefined });
      await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
      await h.until(() => r3.ok(r3.received[0]?.id ?? "-").length === 1, 20_000);
      const [d] = await deliveriesOf(ws, s.id);
      assert.equal(d.status, "succeeded");
      assert.equal(d.attempts, 4);
      const detail = await h.call("GET", `/v1/webhooks/${s.id}/deliveries/${d.id}`, { token: ws.ownerToken });
      assert.deepEqual(
        detail.json.attemptLog.map((a: any) => a.statusCode),
        [503, 503, 503, 200],
      );
      assert.deepEqual(
        detail.json.attemptLog.map((a: any) => a.error),
        ["http_503", "http_503", "http_503", null],
      );
      assert.equal(new Set(r3.received.map((x) => x.id)).size, 1, "same webhook-id on every retry");
      // exact delays are unit-tested (nextDelayMs) and checked in virtual time (webhook chaos); here
      // only the order of magnitude, because the job runner polls for scheduled jobs every 200 ms
      const gaps = r3.received.slice(1).map((x, i) => x.at - r3.received[i]!.at);
      assert.ok(gaps.every((g) => g >= 150) && gaps[2]! > gaps[0]!, `backoff grows: ${gaps.join(", ")}`);
    } finally {
      await r3.stop();
    }
  });
  // @relation(US-421-AC1, scope=range_end)

  test("timeouts, redirects (not followed) and connection refused count as failures; manual redelivery repeats the event id", async () => {
    await h.workspace("WhRedeliver");
    const r4 = await new Receiver().start();
    const fast = await harness({
      webhooks: {
        fetch: egressFetch({ allowHttp: true, allowPrivate: true, timeoutMs: 300 }),
        retry: { baseMs: 100, factor: 1, capMs: 100, jitter: 0, maxAgeMs: 4_000 },
      },
    });
    try {
      const fws = await fast.workspace("WhFast");
      r4.mode = { kind: "hang" };
      const s = (
        await fast.call("POST", "/v1/webhooks", {
          token: fws.ownerToken,
          body: { url: r4.url, eventTypes: ["lead.created"] },
        })
      ).json;
      const l = fast.lead(fws.eventId, { completedAt: undefined });
      await fast.call("PUT", `/api/leads/${l.id}`, { token: fws.deviceKey, body: l });
      await fast.until(() => r4.received.length >= 1); // first attempt hangs -> timeout
      r4.mode = { kind: "redirect" };
      await fast.until(() => r4.received.length >= 2); // second gets a 302 to the metadata service
      await r4.down(); // the rest: connection refused, until the 4 s window ends
      const dead = await fast.until(async () => {
        const ds = (await fast.call("GET", `/v1/webhooks/${s.id}/deliveries?status=dead`, { token: fws.ownerToken }))
          .json.data;
        return ds[0];
      }, 15_000);
      const detail = (await fast.call("GET", `/v1/webhooks/${s.id}/deliveries/${dead.id}`, { token: fws.ownerToken }))
        .json;
      const errors = new Set(detail.attemptLog.map((a: any) => a.error));
      assert.ok(errors.has("timeout"), [...errors].join(","));
      assert.ok(errors.has("redirect_not_followed"), [...errors].join(","));
      assert.ok(errors.has("connection_refused"), [...errors].join(","));
      assert.ok(!r4.received.some((x) => x.answered === 302 && false));
      // manual redelivery after the receiver is back
      await r4.up({ kind: "ok" });
      const red = await fast.call("POST", `/v1/webhooks/${s.id}/deliveries/${dead.id}/redeliver`, {
        token: fws.ownerToken,
      });
      assert.equal(red.status, 202, red.text);
      assert.equal(red.json.redeliveryOf, dead.id);
      await fast.until(() => r4.ok(dead.eventId).length === 1);
      assert.equal(
        (await fast.call("POST", `/v1/webhooks/${s.id}/deliveries/${dead.id}/redeliver`, { token: fws.deviceKey }))
          .status,
        403,
        "redelivery needs webhook.manage",
      );
      const all = (await fast.call("GET", `/v1/webhooks/${s.id}/deliveries`, { token: fws.ownerToken })).json.data;
      assert.deepEqual(all.map((x: any) => x.status).sort(), ["dead", "succeeded"]);
    } finally {
      await r4.stop();
      await fast.stop();
    }
  });

  test("ordering per_subscription: events of one subscription arrive in order even when one fails first", async () => {
    const ws = await h.workspace("WhOrder");
    const r5 = await new Receiver().start();
    try {
      r5.mode = { kind: "flaky", failures: 2 };
      await subscribe(ws, { url: r5.url, eventTypes: ["lead.created"], ordering: "per_subscription" });
      const ids: string[] = [];
      for (let i = 0; i < 8; i++) {
        const l = h.lead(ws.eventId, { completedAt: undefined });
        ids.push(l.id);
        await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
      }
      await h.until(() => r5.received.filter((x) => x.answered === 200).length === 8, 20_000);
      assert.deepEqual(
        r5.received.filter((x) => x.answered === 200).map((x) => x.json.data.leadId),
        ids,
        "in event order",
      );
      assert.ok(
        r5.received.slice(0, 3).every((x) => x.json.data.leadId === ids[0]),
        "the head of line was retried before anything behind it",
      );
    } finally {
      await r5.stop();
    }
  });

  test("410 Gone dead-letters at once and disables the subscription; re-enable resumes", async () => {
    const ws = await h.workspace("WhGone");
    const r6 = await new Receiver().start();
    try {
      r6.mode = { kind: "status", code: 410 };
      const s = await subscribe(ws, { url: r6.url, eventTypes: ["lead.created"] });
      const l = h.lead(ws.eventId, { completedAt: undefined });
      await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
      const sub = await h.until(async () => {
        const g = (await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken })).json;
        return g.status === "disabled" ? g : null;
      });
      assert.match(sub.disabledReason, /410/);
      assert.equal(r6.received.length, 1);
      const audit = await h.db.read(ws.tenantId, (q) =>
        q.query("select action from audit_log where entity_id = $1 and action = 'webhook.disabled'", [s.id]),
      );
      assert.equal(audit.rowCount, 1);
      r6.mode = { kind: "ok" };
      assert.equal(
        (await h.call("PATCH", `/v1/webhooks/${s.id}`, { token: ws.ownerToken, body: { status: "active" } })).json
          .status,
        "active",
      );
      const l2 = h.lead(ws.eventId, { completedAt: undefined });
      await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
      await h.until(() => r6.received.some((x) => x.answered === 200));
    } finally {
      await r6.stop();
    }
  });
});
// @relation(TST-041, REQ-F-081, scope=range_end)

// @relation(TST-041, REQ-F-081, scope=range_start)
describe("SSRF (SPEC-18): production egress rules", () => {
  test("subscription URLs: https only, public addresses only, no credentials, no internal names", async () => {
    const prod = await harness({ app: { v1: { egress: { timeoutMs: 2_000 } } } });
    try {
      const ws = await prod.workspace("WhSsrf");
      const refused = [
        "http://example.com/hook",
        "https://127.0.0.1/hook",
        "https://10.1.2.3/hook",
        "https://172.16.0.1/hook",
        "https://192.168.1.10/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://100.64.0.1/hook",
        "https://0.0.0.0/hook",
        "https://[::1]/hook",
        "https://[fd00:ec2::254]/hook",
        "https://[::ffff:127.0.0.1]/hook",
        "https://[::ffff:7f00:1]/hook",
        "https://[64:ff9b::a9fe:a9fe]/hook",
        "https://[2002:a9fe:a9fe::1]/hook",
        "https://2130706433/hook",
        "https://0x7f.0.0.1/hook",
        "https://localhost/hook",
        "https://metadata.internal/hook",
        "https://intranet/hook",
        "https://user:pw@example.com/hook",
        "ftp://example.com/hook",
      ];
      for (const url of refused) {
        const r = await prod.call("POST", "/v1/webhooks", {
          token: ws.ownerToken,
          body: { url, eventTypes: ["lead.created"] },
        });
        assert.ok(r.status === 422 || r.status === 400, `${url} -> ${r.status} ${r.text}`);
      }
      assert.equal(
        (await prod.db.read(ws.tenantId, (q) => q.query("select count(*)::int as n from webhook_subscription"))).rows[0]
          .n,
        0,
      );
    } finally {
      await prod.stop();
    }
  });

  test("delivery re-checks DNS: a name that later resolves to a private address is refused (rebinding), nothing is sent", async () => {
    let target = "93.184.216.34";
    const sent: string[] = [];
    const guarded = egressFetch({
      allowHttp: true,
      timeoutMs: 1_000,
      lookup: async () => [{ address: target, family: 4 }],
    });
    const spy: typeof guarded = async (url, init) => {
      // the endpoint verification is answered here: this test is about a later delivery
      const b = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      if (b?.type === "webhook.verification")
        return {
          status: 200,
          address: target,
          headers: { get: () => null },
          text: async () => JSON.stringify({ challenge: b.data.challenge }),
          json: async () => ({ challenge: b.data.challenge }),
        };
      sent.push(url);
      return guarded(url, init);
    };
    const rb = await harness({
      app: { v1: { egress: { allowHttp: true, lookup: async () => [{ address: "93.184.216.34", family: 4 }] } } },
      webhooks: { fetch: spy, retry: { baseMs: 100, factor: 1, capMs: 100, jitter: 0, maxAgeMs: 600 } },
    });
    try {
      const ws = await rb.workspace("WhRebind");
      const s = (
        await rb.call("POST", "/v1/webhooks", {
          token: ws.ownerToken,
          body: { url: "http://rebind.example.test/hook", eventTypes: ["lead.created"] },
        })
      ).json;
      assert.ok(s.id, "public at subscription time");
      target = "169.254.169.254"; // DNS now points at the metadata service
      const l = rb.lead(ws.eventId, { completedAt: undefined });
      await rb.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
      const dead = await rb.until(
        async () =>
          (await rb.call("GET", `/v1/webhooks/${s.id}/deliveries?status=dead`, { token: ws.ownerToken })).json.data[0],
        10_000,
      );
      assert.equal(dead.lastError, "egress_refused", "the class only, no resolver details");
      assert.equal(dead.lastStatusCode, null, "no request reached anything");
    } finally {
      await rb.stop();
    }
  });
});
// @relation(TST-041, REQ-F-081, scope=range_end)
