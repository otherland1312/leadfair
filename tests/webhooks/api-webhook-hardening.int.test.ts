// @relation(REQ-F-080, TST-040, REQ-F-081, TST-041, REQ-NF-074, TST-087, REQ-NF-003, scope=file)
// Public API and webhook hardening: key revocation, scopes, consent, exports, erasure, verification,
// ETags, change feed order, secret rotation, delivery recovery, token limits, slow receivers.
//   public API, webhooks
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { egressFetch } from "@leadfair/egress";
import { eraseLeadCrmData } from "../../apps/api/src/crm/erasure.ts";
import { harness, TEST_EGRESS, TEST_KEYS, type Harness } from "../helpers/harness.ts";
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

const idem = () => ({ "idempotency-key": randomUUID() });
const body = (eventId: string, over: Record<string, unknown> = {}) => ({
  eventId,
  contact: { lastName: `R${randomUUID().slice(0, 6)}` },
  ...over,
});
const ANSWERS = { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true };
/** a lead the (fake) CRM accepts: full contact, required answers */
const crmBody = (eventId: string, over: Record<string, unknown> = {}) =>
  body(eventId, {
    contact: {
      firstName: "Ada",
      lastName: "Api",
      email: `ada-${randomUUID().slice(0, 8)}@api.test`,
      company: `Api ${randomUUID().slice(0, 4)} GmbH`,
    },
    answers: ANSWERS,
    ...over,
  });
async function key(ws: Ws, scopes: string[]) {
  const r = await h.call("POST", "/api/api-keys", {
    token: ws.ownerToken,
    body: { name: `k-${randomUUID().slice(0, 4)}`, scopes },
  });
  assert.equal(r.status, 201, r.text);
  return { key: r.json.key as string, id: r.json.id as string };
}
async function subscribe(token: string, b: Record<string, unknown>) {
  const r = await h.call("POST", "/v1/webhooks", { token, body: b });
  assert.equal(r.status, 201, r.text);
  return r.json as { id: string; secret: string; status: string; url: string; createdBy: string };
}
const deliveryCount = (ws: Ws, sub: string) =>
  h.db.read(ws.tenantId, async (q) =>
    Number(
      (await q.query("select count(*)::int as n from webhook_delivery where subscription_id = $1", [sub])).rows[0].n,
    ),
  );
const newLead = async (ws: Ws, over: Record<string, unknown> = {}) => {
  const r = await h.call("POST", "/v1/leads", { token: ws.deviceKey, body: body(ws.eventId, over), headers: idem() });
  assert.equal(r.status, 201, r.text);
  return r.json as { id: string; version: number };
};
const WH = ["webhook.read", "webhook.manage"];

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("revoked or expired keys stop their subscriptions", () => {
  test("revoking the key disables its subscriptions (audited); an expired key's subscription gets no events", async () => {
    const ws = await h.workspace("RvKey");
    const k = await key(ws, [...WH, "lead.read"]);
    const s = await subscribe(k.key, { url: rx.url, eventTypes: ["lead.created"] });
    assert.equal(s.status, "active");
    await newLead(ws);
    await h.until(async () => (await deliveryCount(ws, s.id)) === 1);
    assert.equal((await h.call("DELETE", `/api/api-keys/${k.id}`, { token: ws.ownerToken })).status, 200);
    const sub = await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken });
    assert.equal(sub.json.status, "disabled");
    assert.match(sub.json.disabledReason, /revoked/);
    await newLead(ws);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await deliveryCount(ws, s.id), 1, "no delivery after the revocation");
    const audit = await h.db.read(ws.tenantId, (q) =>
      q.query("select action from audit_log where entity_id = $1 order by seq", [s.id]),
    );
    assert.ok(audit.rows.some((r) => r.action === "webhook.disabled"));

    const k2 = await key(ws, [...WH, "lead.read"]);
    const s2 = await subscribe(k2.key, { url: rx.url, eventTypes: ["lead.created"] });
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update api_key set expires_at = created_at + interval '1 millisecond' where id = $1", [k2.id]),
    );
    await newLead(ws);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await deliveryCount(ws, s2.id), 0, "an expired key's subscription gets nothing");
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("an API key manages only its own subscriptions; URL tokens for the creator only", () => {
  test("a webhook.manage key cannot see, redirect, re-key or read deliveries of the owner's subscription", async () => {
    const ws = await h.workspace("WhOwn");
    const owner = await subscribe(ws.ownerToken, {
      url: `${rx.url}?token=OWNERSECRET123`,
      eventTypes: ["lead.created"],
    });
    const k = await key(ws, [...WH, "lead.read"]);
    const list = await h.call("GET", "/v1/webhooks", { token: k.key });
    assert.equal(list.status, 200);
    assert.ok(!list.text.includes(owner.id) && !list.text.includes("OWNERSECRET123"));
    assert.equal((await h.call("GET", `/v1/webhooks/${owner.id}`, { token: k.key })).status, 404);
    assert.equal(
      (await h.call("PATCH", `/v1/webhooks/${owner.id}`, { token: k.key, body: { url: `${rx.url}?evil=1` } })).status,
      404,
    );
    assert.equal(
      (await h.call("POST", `/v1/webhooks/${owner.id}/rotate-secret`, { token: k.key, body: {} })).status,
      404,
    );
    assert.equal((await h.call("GET", `/v1/webhooks/${owner.id}/deliveries`, { token: k.key })).status, 404);
    const mine = await subscribe(k.key, { url: `${rx.url}?token=KEYSECRET456`, eventTypes: ["lead.created"] });
    assert.match(mine.url, /KEYSECRET456/, "the creator sees its URL");
    assert.equal(mine.createdBy, `apikey:${k.id}`);
    const seenByOwner = await h.call("GET", `/v1/webhooks/${mine.id}`, { token: ws.ownerToken });
    assert.equal(seenByOwner.status, 200);
    assert.ok(!seenByOwner.text.includes("KEYSECRET456"), "the query string is masked for everyone else");
    assert.match(seenByOwner.json.url, /\?\[redacted\]$/);
    assert.equal(seenByOwner.json.createdBy, `apikey:${k.id}`);
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("subscriptions need the data scope of their event types", () => {
  test("webhook scopes alone get no lead or export events", async () => {
    const ws = await h.workspace("WhScope2");
    const bare = await key(ws, WH);
    const r = await h.call("POST", "/v1/webhooks", {
      token: bare.key,
      body: { url: rx.url, eventTypes: ["lead.created"] },
    });
    assert.equal(r.status, 403, r.text);
    assert.equal(r.json.code, "insufficient_scope");
    const reader = await key(ws, [...WH, "lead.read"]);
    assert.equal(
      (await h.call("POST", "/v1/webhooks", { token: reader.key, body: { url: rx.url, eventTypes: ["export.ready"] } }))
        .status,
      403,
      "export.ready needs lead.export",
    );
    assert.equal(
      (await h.call("POST", "/v1/webhooks", { token: reader.key, body: { url: rx.url, eventTypes: ["lead.created"] } }))
        .status,
      201,
    );
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-100, TST-040, scope=range_start)
describe("consent cannot be created or overwritten through /v1", () => {
  test("POST and PATCH refuse consent; the booth's consent record and its audit stay", async () => {
    const ws = await h.workspace("Consent");
    const consent = {
      marketingEmail: true,
      capturedAt: "2020-01-01T00:00:00Z",
      noticeVersion: "v1",
      signature: "data:image/png;base64,AAAA",
    };
    assert.equal(
      (await h.call("POST", "/v1/leads", { token: ws.deviceKey, body: body(ws.eventId, { consent }), headers: idem() }))
        .status,
      400,
    );
    const booth = h.lead(ws.eventId, {
      consent: { marketingEmail: false, capturedAt: new Date().toISOString(), noticeVersion: "v2" },
    });
    assert.equal((await h.call("PUT", `/api/leads/${booth.id}`, { token: ws.deviceKey, body: booth })).status, 200);
    const g = await h.call("GET", `/v1/leads/${booth.id}`, { token: ws.deviceKey });
    const p = await h.call("PATCH", `/v1/leads/${booth.id}`, {
      token: ws.deviceKey,
      body: { policy: "overwrite", consent: { ...consent, marketingEmail: true } },
      headers: { "if-match": g.headers.get("etag")! },
    });
    assert.equal(p.status, 400, p.text);
    const c = await h.call("GET", `/v1/leads/${booth.id}/consent`, { token: ws.deviceKey });
    assert.deepEqual([c.json.marketingEmail, c.json.noticeVersion, c.json.hasSignature], [false, "v2", false]);
  });
});
// @relation(REQ-F-100, TST-040, scope=range_end)

// @relation(REQ-F-080, TST-040, scope=range_start)
describe("capture time and attribution", () => {
  test("capturedAt outside the last 90 days is 422; capturedBy is the caller", async () => {
    const ws = await h.workspace("CapT");
    for (const capturedAt of [
      "2999-01-01T00:00:00Z",
      "2020-01-01T00:00:00Z",
      new Date(Date.now() + 3_600_000).toISOString(),
    ]) {
      const r = await h.call("POST", "/v1/leads", {
        token: ws.deviceKey,
        body: body(ws.eventId, { capturedAt }),
        headers: idem(),
      });
      assert.equal(r.status, 422, capturedAt);
      assert.equal(r.json.code, "timestamp_out_of_range");
    }
    const ok = await h.call("POST", "/v1/leads", {
      token: ws.deviceKey,
      body: body(ws.eventId, { capturedAt: new Date(Date.now() - 86_400_000).toISOString() }),
      headers: idem(),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.capturedBy, "device", "the key's name, not a client-chosen one");
    assert.equal(
      (
        await h.call("POST", "/v1/leads", {
          token: ws.deviceKey,
          body: body(ws.eventId, { capturedBy: "Someone Else" }),
          headers: idem(),
        })
      ).status,
      400,
    );
  });
});
// @relation(REQ-F-080, TST-040, scope=range_end)

// @relation(REQ-F-066, TST-040, scope=range_start)
describe("export files expire without any API call", () => {
  test("the maintenance job purges an expired file; the cron is registered", async () => {
    const ws = await h.workspace("ExpP");
    await newLead(ws);
    const e = await h.call("POST", "/v1/exports", { token: ws.deviceKey, body: { format: "csv" } });
    assert.equal(e.status, 202);
    await h.until(
      async () =>
        (await h.db.read(ws.tenantId, (q) => q.query("select status from api_export where id = $1", [e.json.id])))
          .rows[0].status === "ready",
    );
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update api_export set expires_at = now() - interval '7 days' where id = $1", [e.json.id]),
    );
    const st = await h.maintenance({ tenants: [ws.tenantId] });
    assert.ok(st.exportsPurged >= 1);
    const row = (
      await h.db.read(ws.tenantId, (q) => q.query("select status, content from api_export where id = $1", [e.json.id]))
    ).rows[0];
    assert.deepEqual([row.status, row.content], ["expired", null]);
    const { GraphileJobRunner } = await import("@leadfair/jobs");
    const { registerOpenPlatformJobs } = await import("../../apps/api/src/v1/jobs.ts");
    const runner = new GraphileJobRunner({ pool: h.jobsPool, namespace: "cronprobe" });
    registerOpenPlatformJobs({ db: h.db, jobs: runner, keyring: h.keyring });
    assert.deepEqual(runner.schedules(), [["webhook.maintenance", "* * * * *"]]);
    assert.equal(runner.poolOf("webhook.maintenance"), "webhooks");
  });

  test("an export over the row cap fails instead of being truncated", async () => {
    const ws = await h.workspace("ExpCap");
    const { exportLimits } = await import("../../apps/api/src/v1/exports.ts");
    const prev = exportLimits.maxRows;
    exportLimits.maxRows = 2;
    try {
      for (let i = 0; i < 3; i++) await newLead(ws);
      const e = await h.call("POST", "/v1/exports", { token: ws.deviceKey, body: { format: "csv" } });
      const done = await h.until(async () => {
        const r = await h.call("GET", `/v1/exports/${e.json.id}`, { token: ws.deviceKey });
        return r.json.status !== "pending" ? r : null;
      });
      assert.equal(done!.json.status, "failed");
    } finally {
      exportLimits.maxRows = prev;
    }
  });
});
// @relation(REQ-F-066, TST-040, scope=range_end)

describe("SPEC-24 erasure waits for an export that is rendering", () => {
  test("an export that commits a lead after the erasure started is deleted by that erasure", async () => {
    const ws = await h.workspace("EraseRace");
    const lead = await newLead(ws);
    const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
    const exportId = randomUUID();
    await h.db.command(sys, (tx) =>
      tx.q(
        "insert into api_export (tenant_id, id, format, status, created_by) values ($1, $2, 'csv', 'pending', 'apikey:x')",
        [ws.tenantId, exportId],
      ),
    );
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // the export job: lock the row, read the leads (the lead is still there), write the file later
    const job = h.db.command(sys, async (tx) => {
      await tx.q("select * from api_export where tenant_id = $1 and id = $2 for update", [ws.tenantId, exportId]);
      locked();
      await gate;
      await tx.q(
        "update api_export set status = 'ready', lead_ids = $3, content = '\\x00', ready_at = now(), expires_at = now() + interval '1 day' where tenant_id = $1 and id = $2",
        [ws.tenantId, exportId, [lead.id]],
      );
    });
    await isLocked;
    let erased = false;
    const erasure = h.db
      .command({ tenantId: ws.tenantId, actor: { type: "system", id: "erasure" } }, (tx) =>
        eraseLeadCrmData(tx, lead.id),
      )
      .then((r) => {
        erased = true;
        return r;
      });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(erased, false, "the erasure waits for the rendering export");
    release();
    await job;
    const out = await erasure;
    assert.equal(out.exports, 1);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select 1 from api_export where id = $1", [exportId]))).rowCount,
      0,
    );
  });
});

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("endpoint verification, subscription limit", () => {
  test("an endpoint that does not answer the challenge stays unverified and gets nothing; verify activates it", async () => {
    const ws = await h.workspace("WhVerify");
    const r2 = await new Receiver().start();
    try {
      r2.challenge = "refuse";
      const s = await subscribe(ws.ownerToken, { url: r2.url, eventTypes: ["lead.created"] });
      assert.equal(s.status, "unverified");
      assert.equal(r2.challenges.length, 1);
      const sig = r2.challenges[0]!;
      assert.ok(r2.verified(s.secret, sig), "the challenge is signed like a delivery");
      await newLead(ws);
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await deliveryCount(ws, s.id), 0);
      assert.equal(r2.received.length, 0);
      r2.challenge = "wrong";
      const v1 = await h.call("POST", `/v1/webhooks/${s.id}/verify`, { token: ws.ownerToken });
      assert.equal(v1.json.status, "unverified");
      assert.match(v1.json.verificationError, /challenge_not_echoed/);
      r2.challenge = "echo";
      const v2 = await h.call("POST", `/v1/webhooks/${s.id}/verify`, { token: ws.ownerToken });
      assert.equal(v2.json.status, "active");
      const l = await newLead(ws);
      await h.until(() => r2.received.some((x) => x.json?.data?.leadId === l.id));
      // a URL change is verified again before events go there
      const r3 = await new Receiver().start();
      try {
        r3.challenge = "refuse";
        const g = await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken });
        const p = await h.call("PATCH", `/v1/webhooks/${s.id}`, {
          token: ws.ownerToken,
          body: { url: r3.url },
          headers: { "if-match": g.headers.get("etag")! },
        });
        assert.equal(p.json.status, "unverified");
      } finally {
        await r3.stop();
      }
    } finally {
      await r2.stop();
    }
  });

  test("the subscription limit holds under concurrent creates", async () => {
    const ws = await h.workspace("WhLimit");
    const { MAX_SUBSCRIPTIONS } = await import("../../apps/api/src/v1/webhooks.ts");
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      for (let i = 0; i < MAX_SUBSCRIPTIONS - 2; i++)
        await tx.q(
          "insert into webhook_subscription (tenant_id, url, event_types, secret, created_by, status) values ($1, 'https://example.com/h', '{lead.created}', '\\x00', 'user:x', 'disabled')",
          [ws.tenantId],
        );
    });
    const rs = await Promise.all(
      Array.from({ length: 8 }, () =>
        h.call("POST", "/v1/webhooks", { token: ws.ownerToken, body: { url: rx.url, eventTypes: ["lead.created"] } }),
      ),
    );
    assert.equal(rs.filter((r) => r.status === 201).length, 2, rs.map((r) => r.status).join(","));
    assert.ok(rs.filter((r) => r.status !== 201).every((r) => r.json.code === "too_many_webhooks"));
  });

  test("delivery attempts per workspace are rate limited (rescheduled, not counted)", async () => {
    const ws = await h.workspace("WhRate");
    const r2 = await new Receiver().start();
    const prev = { ...h.deliverer.limits };
    try {
      await subscribe(ws.ownerToken, { url: r2.url, eventTypes: ["lead.created"] });
      h.deliverer.limits = { tenantRatePerSec: 2, tenantBurst: 2, tenantInFlight: 10 };
      const t0 = Date.now();
      for (let i = 0; i < 6; i++) await newLead(ws);
      await h.until(() => r2.received.length >= 6, 20_000);
      const firstSecond = r2.received.filter((x) => x.at - t0 < 900).length;
      assert.ok(firstSecond <= 4, `burst 2 + 2/s: ${firstSecond} in the first 0.9 s`);
      const ds = await h.db.read(ws.tenantId, (q) => q.query("select attempts from webhook_delivery"));
      assert.ok(
        ds.rows.every((d) => Number(d.attempts) === 1),
        "throttling costs no attempt",
      );
    } finally {
      h.deliverer.limits = prev;
      await r2.stop();
    }
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-080, TST-040, scope=range_start)
describe("ETag and version follow every representation change", () => {
  test("a CRM sync changes the ETag (no stale 304); webhook data.version increases per lead", async () => {
    const ws = await h.workspace("Etag");
    const r2 = await new Receiver().start();
    try {
      await subscribe(ws.ownerToken, { url: r2.url, eventTypes: ["lead.created", "lead.completed", "lead.synced"] });
      const c = await h.call("POST", "/v1/leads", { token: ws.deviceKey, body: crmBody(ws.eventId), headers: idem() });
      const e1 = c.headers.get("etag")!;
      const done = await h.call("PATCH", `/v1/leads/${c.json.id}`, {
        token: ws.deviceKey,
        body: { complete: true },
        headers: { "if-match": e1 },
      });
      assert.equal(done.status, 200, done.text);
      const e2 = done.headers.get("etag")!;
      await h.until(
        async () =>
          (await h.call("GET", `/v1/leads/${c.json.id}`, { token: ws.deviceKey })).json.crm.status === "synced",
      );
      const g = await h.call("GET", `/v1/leads/${c.json.id}`, {
        token: ws.deviceKey,
        headers: { "if-none-match": e2 },
      });
      assert.equal(g.status, 200, "synced since e2: not 304");
      assert.notEqual(g.headers.get("etag"), e2);
      assert.equal(g.json.version, Number(g.headers.get("etag")!.replace(/\D/g, "")));
      const evs = await h.until(() => {
        const mine = r2.received.filter((x) => x.json?.data?.leadId === c.json.id);
        return mine.length >= 3 ? mine : null;
      });
      const byType = Object.fromEntries(evs!.map((x) => [x.json.type, x.json.data.version]));
      assert.ok(
        byType["lead.created"] < byType["lead.completed"] && byType["lead.completed"] < byType["lead.synced"],
        JSON.stringify(byType),
      );
    } finally {
      await r2.stop();
    }
  });
});
// @relation(REQ-F-080, TST-040, scope=range_end)

/** Waits until every transaction that was running (or committed) before this call has ended, on the whole server. */
async function horizonPassed() {
  const { rows } = await h.owner.query("select pg_snapshot_xmax(pg_current_snapshot())::text as x");
  const target = rows[0].x as string;
  // event-driven: ends as soon as older transactions end; the bound only stops a stuck run
  await h.until(
    async () =>
      (await h.owner.query("select pg_snapshot_xmin(pg_current_snapshot()) >= $1::xid8 as ok", [target])).rows[0].ok,
    60_000,
  );
}

// @relation(REQ-F-080, TST-040, scope=range_start)
describe("change feed in commit order", () => {
  test("a transaction that commits late is not skipped; the last page has a cursor; CRM changes are in the feed", async () => {
    const ws = await h.workspace("Feed");
    const l1 = await newLead(ws);
    const l2 = await newLead(ws);
    const feed = async (cursor?: string) =>
      (
        await h.call("GET", `/v1/leads?sort=updatedAt&limit=100${cursor ? `&cursor=${cursor}` : ""}`, {
          token: ws.deviceKey,
        })
      ).json as { data: any[]; nextCursor: string | null };
    let cur = (await feed()).nextCursor!;
    assert.ok(cur, "a cursor on the last page");
    const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let written!: () => void;
    const isWritten = new Promise<void>((r) => (written = r));
    // T1 changes L1 and stays open; T2 changes L2 and commits
    const t1 = h.db.command(sys, async (tx) => {
      await tx.q("update lead set notes = 'late', updated_at = now() where tenant_id = $1 and id = $2", [
        ws.tenantId,
        l1.id,
      ]);
      written();
      await gate;
    });
    await isWritten;
    await h.db.command(sys, (tx) =>
      tx.q("update lead set notes = 'early', updated_at = now() where tenant_id = $1 and id = $2", [
        ws.tenantId,
        l2.id,
      ]),
    );
    const seen: string[] = [];
    const p1 = await feed(cur);
    seen.push(...p1.data.map((x) => x.id));
    cur = p1.nextCursor!;
    release();
    await t1;
    // the feed lists changes below the oldest running transaction of the whole server, so other databases'
    // transactions (parallel test shards, migrations) delay it: wait for that horizon, then read without polling
    await horizonPassed();
    const p2 = await feed(cur);
    seen.push(...p2.data.map((x) => x.id));
    cur = p2.nextCursor!;
    assert.ok(seen.includes(l1.id) && seen.includes(l2.id), "the late commit and the early one are both in the feed");
    // a CRM-state-only change shows up too
    await h.db.command(sys, (tx) =>
      tx.q("update lead_sync set attempts = attempts + 1 where tenant_id = $1 and lead_id = $2", [ws.tenantId, l2.id]),
    );
    await horizonPassed();
    assert.ok(
      (await feed(cur)).data.some((x) => x.id === l2.id),
      "a CRM-state change moves the lead to the end of the feed",
    );
  });
});
// @relation(REQ-F-080, TST-040, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("rotation keeps every secret in its overlap; Idempotency-Key", () => {
  test("a retried rotation (lost response) keeps the first secret signing; a replay with the key is 409", async () => {
    const ws = await h.workspace("Rot2");
    const r2 = await new Receiver().start();
    try {
      const s0 = await subscribe(ws.ownerToken, { url: r2.url, eventTypes: ["lead.created"] });
      const k = randomUUID();
      const s1 = await h.call("POST", `/v1/webhooks/${s0.id}/rotate-secret`, {
        token: ws.ownerToken,
        body: { overlapSeconds: 3600 },
        headers: { "idempotency-key": k },
      });
      assert.equal(s1.status, 200);
      const replay = await h.call("POST", `/v1/webhooks/${s0.id}/rotate-secret`, {
        token: ws.ownerToken,
        body: { overlapSeconds: 3600 },
        headers: { "idempotency-key": k },
      });
      assert.equal(replay.status, 409);
      assert.equal(replay.json.code, "already_rotated");
      // the response of s1 was "lost": the client rotates again without a key
      const s2 = await h.call("POST", `/v1/webhooks/${s0.id}/rotate-secret`, {
        token: ws.ownerToken,
        body: { overlapSeconds: 3600 },
      });
      assert.equal(s2.status, 200);
      const l = await newLead(ws);
      const d = await h.until(() => r2.received.find((x) => x.json?.data?.leadId === l.id));
      for (const s of [s0.secret, s1.json.secret, s2.json.secret])
        assert.ok(r2.verified(s, d!), "every secret inside its overlap still verifies");
    } finally {
      await r2.stop();
    }
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("the sweeper recovers deliveries whose job died", () => {
  test("a pending delivery without a job and a delivering one held by a dead worker are delivered", async () => {
    const ws = await h.workspace("Sweep");
    const r2 = await new Receiver().start();
    try {
      const s = await subscribe(ws.ownerToken, { url: r2.url, eventTypes: ["lead.created"] });
      const l = await newLead(ws);
      await h.until(() => r2.received.some((x) => x.json?.data?.leadId === l.id));
      const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
      const orphan = await h.db.command(sys, async (tx) => {
        const o = (
          await tx.q("select outbox_id, event_id from webhook_delivery where subscription_id = $1 limit 1", [s.id])
        ).rows[0];
        const a = (
          await tx.q(
            "insert into webhook_delivery (tenant_id, subscription_id, outbox_id, event_id, event_type, status, next_attempt_at, created_at) values ($1, $2, $3, $4, 'lead.created', 'pending', now() - interval '10 minutes', now() - interval '10 minutes') returning id",
            [ws.tenantId, s.id, o.outbox_id, o.event_id],
          )
        ).rows[0].id;
        const b = (
          await tx.q(
            "insert into webhook_delivery (tenant_id, subscription_id, outbox_id, event_id, event_type, status, attempts, lease_token, lease_until, created_at) values ($1, $2, $3, $4, 'lead.created', 'delivering', 1, gen_random_uuid(), now() - interval '5 minutes', now() - interval '10 minutes') returning id",
            [ws.tenantId, s.id, o.outbox_id, o.event_id],
          )
        ).rows[0].id;
        return [a as string, b as string];
      });
      // a dead worker still holds b's job (graphile would wait 4 h before it retries it)
      await h.jobsPool.query(
        `insert into graphile_worker._private_jobs (task_id, payload, key, locked_at, locked_by, max_attempts)
         select t.id, json_build_object('tenantId', $1::text, 'deliveryId', $2::text), $3, now(), 'dead-worker', 25 from graphile_worker._private_tasks t where t.identifier = $4`,
        [ws.tenantId, orphan[1], `${h.namespace}.whd.${orphan[1]}`, `${h.namespace}.webhook.deliver`],
      );
      const st = await h.maintenance({ tenants: [ws.tenantId] });
      assert.equal(st.deliveriesRequeued, 2);
      await h.until(async () => {
        const rows = (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select status from webhook_delivery where id = any($1)", [orphan]),
          )
        ).rows;
        return rows.length === 2 && rows.every((r) => r.status === "succeeded");
      });
    } finally {
      await r2.stop();
    }
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("dead letters from our own backlog do not disable a healthy endpoint", () => {
  test("a delivery that expired in the queue does not count towards auto-disable", async () => {
    const ws = await h.workspace("LateDead");
    const s = await subscribe(ws.ownerToken, { url: rx.url, eventTypes: ["lead.created"] });
    const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
    await newLead(ws);
    await h.until(async () => (await deliveryCount(ws, s.id)) === 1);
    const ids = await h.db.command(sys, async (tx) => {
      const o = (
        await tx.q("select outbox_id, event_id from webhook_delivery where subscription_id = $1 limit 1", [s.id])
      ).rows[0];
      const out: string[] = [];
      for (let i = 0; i < 6; i++)
        out.push(
          (
            await tx.q(
              "insert into webhook_delivery (tenant_id, subscription_id, outbox_id, event_id, event_type, next_attempt_at, created_at) values ($1, $2, $3, $4, 'lead.created', now(), now() - interval '25 hours') returning id",
              [ws.tenantId, s.id, o.outbox_id, o.event_id],
            )
          ).rows[0].id,
        );
      return out;
    });
    for (const id of ids) await h.deliverer.deliver(ws.tenantId, id);
    const sub = (await h.call("GET", `/v1/webhooks/${s.id}`, { token: ws.ownerToken })).json;
    assert.equal(sub.status, "active");
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-NF-075, scope=range_start)
describe("token endpoint limits and OAuth metadata", () => {
  test("malformed client ids get no rate-limit bucket; metadata is not cacheable and matches the tokens' issuer", async () => {
    const v1 = (h.app as unknown as { v1: { limiterSizes(): { api: number; token: number } } }).v1;
    const before = v1.limiterSizes();
    for (let i = 0; i < 50; i++) {
      const r = await h.app.request("/v1/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `grant_type=client_credentials&client_id=junk${i}&client_secret=x`,
      });
      assert.equal(r.status, 401);
    }
    assert.deepEqual(v1.limiterSizes(), before, "no bucket for a malformed client id");
    const m = await h.app.request("/.well-known/oauth-authorization-server", { headers: { host: "evil.example" } });
    assert.equal(m.headers.get("cache-control"), "no-store");
    assert.equal(((await m.json()) as { issuer: string }).issuer, h.oauth.issuer);
  });

  test("outside local development a signing key is required; locally it is random per process", async () => {
    const { OAuthIssuer } = await import("../../apps/api/src/v1/auth.ts");
    const required = /OAUTH_TOKEN_SECRET or LEADFAIR_MASTER_KEY is required/;
    assert.throws(() => OAuthIssuer.fromEnv({ NODE_ENV: "development", LEADFAIR_ENV: "staging" }), required);
    assert.throws(() => OAuthIssuer.fromEnv({ NODE_ENV: "production" }), required);
    // production: the key derived from the master key; stable across processes
    const derived = TEST_KEYS.derive("oauth-token");
    const p1 = OAuthIssuer.fromEnv({ NODE_ENV: "production" }, derived);
    const p2 = OAuthIssuer.fromEnv({ NODE_ENV: "production" }, derived);
    assert.ok(
      await p2.verify((await p1.issue({ keyId: randomUUID(), tenantId: randomUUID(), scopes: ["lead.read"] })).token),
    );
    const a = OAuthIssuer.fromEnv({ LEADFAIR_ENV: "dev" });
    const b = OAuthIssuer.fromEnv({ LEADFAIR_ENV: "dev" });
    const t = await a.issue({ keyId: randomUUID(), tenantId: randomUUID(), scopes: ["lead.read"] });
    assert.ok(await a.verify(t.token));
    assert.equal(await b.verify(t.token), null, "no shared development constant");
  });
});
// @relation(REQ-NF-075, scope=range_end)

// @relation(REQ-F-063, TST-040, scope=range_start)
describe("a PATCH does not push past a dedupe review", () => {
  test("editing a lead whose CRM state is review leaves it in review", async () => {
    const ws = await h.workspace("PatchRev");
    const c = await h.call("POST", "/v1/leads", {
      token: ws.deviceKey,
      body: crmBody(ws.eventId, { completedAt: new Date().toISOString() }),
      headers: idem(),
    });
    await h.until(
      async () =>
        (await h.call("GET", `/v1/leads/${c.json.id}/sync`, { token: ws.deviceKey })).json.crm.status === "synced",
    );
    const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
    await h.db.command(sys, (tx) =>
      tx.q("update lead_sync set status = 'review' where tenant_id = $1 and lead_id = $2", [ws.tenantId, c.json.id]),
    );
    const g = await h.call("GET", `/v1/leads/${c.json.id}`, { token: ws.deviceKey });
    const p = await h.call("PATCH", `/v1/leads/${c.json.id}`, {
      token: ws.deviceKey,
      body: { contact: { phone: "+49 511 1" } },
      headers: { "if-match": g.headers.get("etag")! },
    });
    assert.equal(p.status, 200, p.text);
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(
      (await h.call("GET", `/v1/leads/${c.json.id}/sync`, { token: ws.deviceKey })).json.crm.status,
      "review",
    );
  });
});
// @relation(REQ-F-063, TST-040, scope=range_end)

// @relation(REQ-NF-003, REQ-NF-074, scope=range_start)
// separate harness with a 3 s egress deadline: a receiver that hangs
describe("a hanging receiver does not stall CRM sync or other workspaces", () => {
  test("20 deliveries to a tarpit; another lead still reaches the CRM at baseline speed, another workspace's webhook arrives", async () => {
    // webhook pool of 2 with at most 1 attempt in flight per workspace (production: 4 and 2)
    const h2 = await harness({
      concurrency: 2,
      poolMax: 6,
      webhooks: { fetch: egressFetch({ ...TEST_EGRESS, timeoutMs: 3_000 }), limits: { tenantInFlight: 1 } },
    });
    const tar = await new Receiver().start();
    const okRx = await new Receiver().start();
    try {
      const a = await h2.workspace("Tarpit");
      const b = await h2.workspace("Bystander");
      const sync = async (ws: Ws) => {
        const t0 = Date.now();
        const c = await h2.call("POST", "/v1/leads", {
          token: ws.deviceKey,
          body: crmBody(ws.eventId, { completedAt: new Date().toISOString() }),
          headers: idem(),
        });
        await h2.until(
          async () =>
            (await h2.call("GET", `/v1/leads/${c.json.id}/sync`, { token: ws.deviceKey })).json.crm.status === "synced",
          60_000,
        );
        return Date.now() - t0;
      };
      const baseline = await sync(a);
      for (let i = 0; i < 2; i++) {
        const s = await h2.call("POST", "/v1/webhooks", {
          token: a.ownerToken,
          body: { url: tar.url, eventTypes: ["lead.created"] },
        });
        assert.equal(s.status, 201, s.text);
      }
      const sb = await h2.call("POST", "/v1/webhooks", {
        token: b.ownerToken,
        body: { url: okRx.url, eventTypes: ["lead.created"] },
      });
      assert.equal(sb.status, 201);
      tar.mode = { kind: "hang" };
      for (let i = 0; i < 10; i++)
        assert.equal(
          (await h2.call("POST", "/v1/leads", { token: a.deviceKey, body: body(a.eventId), headers: idem() })).status,
          201,
        );
      await h2.until(() => tar.received.length >= 1, 10_000);
      const behind = await sync(a);
      console.log(JSON.stringify({ probe: "hanging-receiver", baselineMs: baseline, crmSyncMsBehindTarpit: behind }));
      assert.ok(
        behind < Math.max(3 * baseline, 2_000),
        `CRM sync ${behind} ms behind the tarpit (baseline ${baseline} ms)`,
      );
      const t0 = Date.now();
      const lb = await h2.call("POST", "/v1/leads", { token: b.deviceKey, body: body(b.eventId), headers: idem() });
      await h2.until(() => okRx.received.some((x) => x.json?.data?.leadId === lb.json.id), 10_000);
      assert.ok(Date.now() - t0 < 4_000, `the other workspace's webhook took ${Date.now() - t0} ms`);
      assert.equal(h2.jobs.poolOf("webhook.deliver"), "webhooks");
      assert.equal(h2.jobs.poolOf("crm.push") ?? "default", "default");
    } finally {
      tar.mode = { kind: "ok" };
      await tar.stop();
      await okRx.stop();
      await h2.stop();
    }
  });
});
// @relation(REQ-NF-003, REQ-NF-074, scope=range_end)
