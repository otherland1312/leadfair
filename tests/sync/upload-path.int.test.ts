// @relation(REQ-F-035, REQ-F-037, REQ-F-040, REQ-F-023, REQ-NF-043, REQ-NF-047, REQ-F-039, scope=file)
// Upload path with RLS (SPEC-05): POST /api/sync/mutations against real Postgres (RLS forced,
// app role), real graphile-worker and the fake CRM. tenant + event scope on every write, clock skew, wipe.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { displayScore } from "@leadfair/capture-core";
import { HlcSource, encodeHlc } from "@leadfair/sync-core";
import { sharedFake } from "@leadfair/badge";
import { harness, demoEvent, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp } from "../helpers/device.ts";
import { badgeRuntime, fakeKey } from "../../apps/api/src/sync/badge.ts";

let h: Harness;
let W: Awaited<ReturnType<Harness["workspace"]>>;
let syncDb: SyncSource;

before(async () => {
  h = await harness();
  W = await h.workspace("Upload");
  syncDb = await openSyncSource();
});
after(async () => {
  await syncDb?.end();
  await h?.stop();
});

const leadsOf = async (token = W.deviceKey) => (await h.call("GET", "/api/leads", { token })).json as any[];

// @relation(REQ-F-035, REQ-F-037, scope=range_start)
describe("write path end to end", () => {
  // @relation(REQ-F-040, TST-024, REQ-F-044, scope=range_start)
  test("a device's offline work arrives intact; completed leads go through the CRM pipeline; status flows back", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    app.net.online = false;
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: {
        firstName: "Maria",
        lastName: "Sync",
        email: `maria-${randomUUID().slice(0, 6)}@sync.test`,
        company: "Sync GmbH",
      },
    });
    await app.repo.setAnswer(id, "interest", ["Drives", "Software"]);
    await app.repo.setAnswer(id, "followup", "Offer");
    await app.repo.setAnswer(id, "timeline", "< 3 months");
    await app.repo.setConsent(id, {
      marketingEmail: true,
      capturedAt: new Date().toISOString(),
      noticeVersion: "consent-v1",
      language: "de",
      signature: "M10 10 L20 20",
    });
    assert.equal((await app.repo.complete(id, demoEvent.questionnaire)).canComplete, true);
    await assert.rejects(app.uploader.uploadOnce(), /upload failed/, "offline: deferred, nothing lost");
    assert.equal(app.db.queueLength(), 6);
    app.net.online = true;
    await app.uploader.drain();
    assert.equal(app.db.queueLength(), 0);
    const server = (await leadsOf()).find((l) => l.id === id);
    assert.equal(server.contact.lastName, "Sync");
    assert.deepEqual(server.answers, { interest: ["Drives", "Software"], followup: "Offer", timeline: "< 3 months" });
    assert.equal(server.consent.signature, "M10 10 L20 20");
    assert.equal(server.consent.language, "de");
    await h.until(async () => (await leadsOf()).find((l) => l.id === id)?.sync.status === "synced");
    const crm = [...h.fakeCrm(W.tenantId).contacts.values()].find((c: any) => c.lastName === "Sync");
    assert.ok(crm, "lead reached the CRM through the push pipeline");
    assert.ok(await app.download());
    const local = (await app.repo.get(id))!;
    assert.equal(local.crm_status, "synced", "In CRM status flows back through the sync rules");
    // Device and server compute the same score
    assert.equal(local.score, displayScore(demoEvent.questionnaire, local, true));
    assert.equal(local.score, 70, "timeline < 3 months (40) + offer (20) + software (10)");
    assert.equal(
      local.score_version,
      (await h.call("GET", `/api/events/${W.eventId}`, { token: W.ownerToken })).json.questionnaireVersionId,
      "rule version stored",
    );
    app.close();
  });
  // @relation(REQ-F-040, TST-024, REQ-F-044, scope=range_end)

  test("duplicate delivery is idempotent: same batch twice -> replayed, one row, one audit entry", async () => {
    const d = new TestDevice();
    const m = d.create(W.eventId, { contact: { lastName: "Twice" } });
    const r1 = await d.send(h, W.deviceKey, [m]);
    const r2 = await d.send(h, W.deviceKey, [m]);
    assert.equal(r1.json.applied[0].replayed, false);
    assert.equal(r2.json.applied[0].replayed, true);
    assert.equal((await leadsOf()).filter((l) => l.id === m.id).length, 1);
    const audit = (await h.call("GET", `/api/audit?entity=lead&entityId=${m.id}`, { token: W.ownerToken }))
      .json as any[];
    assert.equal(audit.filter((a) => a.action === "lead.captured").length, 1);
    assert.ok(
      audit.every((a) => !JSON.stringify(a.diff).includes("Twice")),
      "audit holds paths, never values",
    );
  });

  test("parallel duplicate deliveries of one create: exactly one applies, the rest replay (no duplicate lead)", async () => {
    const d = new TestDevice();
    const m = d.create(W.eventId, { contact: { lastName: "Parallel" } });
    const rs = await Promise.all(Array.from({ length: 6 }, () => d.send(h, W.deviceKey, [m])));
    assert.ok(rs.every((r) => r.status === 200));
    assert.equal(rs.filter((r) => r.json.applied[0].replayed === false).length, 1);
    assert.equal((await leadsOf()).filter((l) => l.id === m.id).length, 1);
  });

  // @relation(REQ-F-037, scope=range_start)
  test("same field on two devices: later HLC wins, the earlier value is kept in conflict_log and flagged", async () => {
    // Deterministic order (the old flake): both edits used to be stamped from the system clock, so they
    // could share one millisecond with counter 0, and the random device ids then decided the tie (HLC
    // total order: wall, counter, node). Device b's clock now runs 2 s behind: its edit is earlier by wall
    // time, whatever the ids and the scheduling.
    const a = new TestDevice();
    const b = new TestDevice(undefined, { now: () => Date.now() - 2_000 });
    const create = a.create(W.eventId, { contact: { lastName: "Base" } });
    await a.send(h, W.deviceKey, [create]);
    const early = b.edit(create.id, { "contact.company": "Early GmbH" });
    const late = a.edit(create.id, { "contact.company": "Late AG" });
    await a.send(h, W.deviceKey, [late]);
    assert.ok(early.patches[0]!.hlc < late.patches[0]!.hlc, "the edit made first carries the smaller HLC");
    const r = await b.send(h, W.deviceKey, [early]);
    assert.equal(r.json.applied[0].conflicts, 1);
    const lead = (await leadsOf()).find((l) => l.id === create.id);
    assert.equal(lead.contact.company, "Late AG");
    const log = await h.db.read(W.tenantId, (q) =>
      q.query("select field, losing_value, side from conflict_log where entity_id = $1", [create.id]),
    );
    assert.deepEqual(log.rows, [{ field: "contact.company", losing_value: "Early GmbH", side: "incoming" }]);
    const row = await h.db.read(W.tenantId, (q) => q.query("select conflicts from lead where id = $1", [create.id]));
    assert.equal(row.rows[0].conflicts, 1);
  });
  // @relation(REQ-F-037, scope=range_end)

  test("answers merge per question across devices; server-only fields and illegal transitions are refused per patch", async () => {
    const a = new TestDevice();
    const b = new TestDevice();
    const create = a.create(W.eventId);
    await a.send(h, W.deviceKey, [create]);
    await a.send(h, W.deviceKey, [a.edit(create.id, { "answers.timeline": "< 3 months" })]);
    const r = await b.send(h, W.deviceKey, [
      b.edit(create.id, { "answers.followup": "Visit", score: 100, status: "synced" }),
    ]);
    assert.deepEqual(r.json.applied[0].dropped.map((x: any) => x.code).sort(), ["illegal_transition", "server_only"]);
    const lead = (await leadsOf()).find((l) => l.id === create.id);
    assert.deepEqual(lead.answers, { timeline: "< 3 months", followup: "Visit" });
    assert.equal(lead.status, "draft");
  });

  // @relation(REQ-NF-047, scope=range_start)
  test("an HLC far ahead of server time is refused as retryable clock_skew", async () => {
    const d = new TestDevice();
    const future = new HlcSource(d.id, { now: () => Date.now() + 30 * 60_000 });
    const m = d.create(W.eventId);
    m.patches = m.patches.map((p) => ({ ...p, hlc: future.now() }));
    const r = await d.send(h, W.deviceKey, [m]);
    assert.equal(r.json.rejected[0].code, "clock_skew");
    assert.equal(r.json.rejected[0].retryable, true);
    assert.ok(Math.abs(r.json.server_time - Date.now()) < 5000);
  });
  // @relation(REQ-NF-047, scope=range_end)

  test("unknown or malformed input: schema errors -> 400; unknown event -> permanent rejection; 413 for huge bodies", async () => {
    const d = new TestDevice();
    assert.equal(
      (await h.call("POST", "/api/sync/mutations", { token: W.deviceKey, body: { device_id: "x", mutations: [] } }))
        .status,
      400,
    );
    const bad = d.create(randomUUID());
    const r = await d.send(h, W.deviceKey, [bad]);
    assert.deepEqual([r.json.rejected[0].code, r.json.rejected[0].retryable], ["unknown_event", false]);
    const again = await d.send(h, W.deviceKey, [bad]);
    assert.equal(again.json.rejected[0].code, "unknown_event", "a refused mutation is answered the same way again");
    const big = await h.call("POST", "/api/sync/mutations", {
      token: W.deviceKey,
      body: { device_id: "x", mutations: [] },
      headers: { "content-length": "99999999" },
    });
    assert.equal(big.status, 413);
  });
});
// @relation(REQ-F-035, REQ-F-037, scope=range_end)

// @relation(REQ-NF-043, scope=range_start)
describe("tenant and event scope on every write", () => {
  test("booth staff scoped to event 1 cannot write into event 2; viewers cannot write at all", async () => {
    const e2 = (
      await h.call("POST", "/api/events", {
        token: W.ownerToken,
        body: {
          slug: `e2-${randomUUID().slice(0, 6)}`,
          name: "E2",
          questionnaire: { id: "q", title: "q", questions: [] },
        },
      })
    ).json.id;
    const staffEmail = `staff-${randomUUID().slice(0, 6)}@upload.test`;
    await h.call("POST", "/api/members", {
      token: W.ownerToken,
      body: { email: staffEmail, role: "booth_staff", eventScopes: [W.eventId] },
    });
    const staff = await h.login(staffEmail, false);
    const d = new TestDevice();
    const inE2 = await d.send(h, staff, [d.create(e2)]);
    assert.deepEqual(
      inE2.json.rejected.map((x: any) => x.code),
      ["forbidden"],
    );
    const otherDevice = new TestDevice();
    const ownerLead = otherDevice.create(e2);
    await otherDevice.send(h, W.ownerToken, [ownerLead]);
    const edit = await d.send(h, staff, [d.edit(ownerLead.id, { notes: "sneaky" })]);
    assert.deepEqual(
      edit.json.rejected.map((x: any) => x.code),
      ["forbidden"],
      "an existing lead outside the scope cannot be edited",
    );
    const viewerEmail = `viewer-${randomUUID().slice(0, 6)}@upload.test`;
    await h.call("POST", "/api/members", { token: W.ownerToken, body: { email: viewerEmail, role: "viewer" } });
    assert.equal((await d.send(h, await h.login(viewerEmail, false), [d.create(W.eventId)])).status, 403);
    assert.equal(
      (await h.call("POST", "/api/sync/mutations", { body: { device_id: "x", mutations: [] } })).status,
      401,
    );
  });

  test("rate limit per device: 429 with Retry-After", async () => {
    // A burst at once. Sent one after the other, every upload now waits for the sync feed (also under the CI's
    // asynchronous commit), and the bucket refills between them (CI "burst above the bucket size is limited")
    const d = new TestDevice();
    const all = await Promise.all(Array.from({ length: 40 }, () => d.send(h, W.deviceKey, [d.create(W.eventId)])));
    const limited = all.find((r) => r.status === 429);
    assert.ok(limited, "burst above the bucket size is limited");
    assert.ok(Number(limited.headers.get("retry-after")) >= 1);
    await new Promise((r) => setTimeout(r, 4200)); // the bucket is per login: refill it for the next tests
  });
});
// @relation(REQ-NF-043, scope=range_end)

// @relation(REQ-F-023, scope=range_start)
describe("badge scans resolve on sync, failed lookups re-resolve without a rescan", () => {
  // @relation(TST-017, REQ-F-023, scope=range_start)
  test("provider down -> scan stays queued; after recovery a retry fills the lead; CRM push waits for it", async () => {
    await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
      token: W.ownerToken,
      body: { provider: { provider: "fake" } },
    });
    const fake = sharedFake(fakeKey(W.tenantId, W.eventId));
    fake.down = true;
    const d = new TestDevice();
    const m = d.create(W.eventId, {
      source: "badge",
      rawQr: "LC-1003",
      answers: { interest: ["Drives"], followup: "Call" },
      completed: true,
    });
    await d.send(h, W.deviceKey, [m]);
    const scan = await h.until(async () =>
      ((await h.call("GET", "/api/badge-scans", { token: W.ownerToken })).json as any[]).find(
        (s) => s.leadId === m.id && s.attempts >= 1,
      ),
    );
    assert.equal(scan.status, "pending");
    assert.match(scan.lastError, /unavailable/, "a category, never the provider's error text");
    assert.equal((await leadsOf()).find((l) => l.id === m.id).sync.status, "pending", "CRM push waits for the badge");
    fake.down = false;
    assert.equal((await h.call("POST", `/api/badge-scans/${scan.id}/resolve`, { token: W.deviceKey })).status, 200);
    await h.until(
      async () =>
        ((await h.call("GET", "/api/badge-scans", { token: W.ownerToken })).json as any[]).find((s) => s.id === scan.id)
          ?.status === "resolved",
    );
    const lead = (await leadsOf()).find((l) => l.id === m.id);
    assert.deepEqual(
      [lead.contact.firstName, lead.contact.lastName, lead.contact.company],
      ["Kenji", "Sato", "Daido Robotics"],
    );
    await h.until(async () => (await leadsOf()).find((l) => l.id === m.id)?.sync.status === "synced");
  });
  // @relation(TST-017, REQ-F-023, scope=range_end)

  // @relation(TST-017, REQ-F-023, scope=range_start)
  test("after an outage the lookup resumes by itself (no rescan, no manual retry)", async () => {
    badgeRuntime.retryBaseMs = 150;
    try {
      await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
        token: W.ownerToken,
        body: { provider: { provider: "fake" } },
      });
      const fake = sharedFake(fakeKey(W.tenantId, W.eventId));
      fake.down = true;
      const d = new TestDevice();
      const m = d.create(W.eventId, { source: "badge", rawQr: "LC-1002" });
      await d.send(h, W.deviceKey, [m]);
      await h.until(async () =>
        ((await h.call("GET", "/api/badge-scans", { token: W.ownerToken })).json as any[]).find(
          (s) => s.leadId === m.id && s.attempts >= 2,
        ),
      );
      fake.down = false;
      await h.until(
        async () =>
          ((await h.call("GET", "/api/badge-scans", { token: W.ownerToken })).json as any[]).find(
            (s) => s.leadId === m.id,
          )?.status === "resolved",
        20_000,
      );
      assert.equal((await leadsOf()).find((l) => l.id === m.id).contact.lastName, "Weber");
    } finally {
      delete badgeRuntime.retryBaseMs;
    }
  });
  // @relation(TST-017, REQ-F-023, scope=range_end)

  // @relation(REQ-F-023, scope=range_start)
  test("a value typed on the device wins over the provider (complement only); no provider -> parked until configured", async () => {
    const e = (
      await h.call("POST", "/api/events", {
        token: W.ownerToken,
        body: {
          slug: `badge-${randomUUID().slice(0, 6)}`,
          name: "Badge Show",
          questionnaire: { id: "q", title: "q", questions: [] },
        },
      })
    ).json.id;
    const d = new TestDevice();
    const m = d.create(e, { source: "badge", rawQr: "LC-1001", contact: { lastName: "Typed" } });
    await d.send(h, W.deviceKey, [m]);
    const parked = await h.until(async () =>
      ((await h.call("GET", `/api/badge-scans?event=${e}`, { token: W.ownerToken })).json as any[]).find(
        (s) => s.leadId === m.id,
      ),
    );
    assert.equal(parked.status, "no_provider");
    const put = await h.call("PUT", `/api/events/${e}/badge-provider`, {
      token: W.ownerToken,
      body: { provider: { provider: "fake" } },
    });
    assert.equal(put.json.requeued, 1, "configuring the provider re-queues parked scans");
    await h.until(
      async () =>
        ((await h.call("GET", `/api/badge-scans?event=${e}`, { token: W.ownerToken })).json as any[]).find(
          (s) => s.id === parked.id,
        )?.status === "resolved",
    );
    const lead = (await leadsOf()).find((l) => l.id === m.id);
    assert.deepEqual([lead.contact.firstName, lead.contact.lastName], ["Anna", "Typed"]);
    const unknown = d.create(e, { source: "badge", rawQr: "NOPE-0000" });
    await d.send(h, W.deviceKey, [unknown]);
    await h.until(
      async () =>
        ((await h.call("GET", `/api/badge-scans?event=${e}`, { token: W.ownerToken })).json as any[]).find(
          (s) => s.leadId === unknown.id,
        )?.status === "not_found",
    );
  });
  // @relation(REQ-F-023, scope=range_end)

  // @relation(REQ-F-022, scope=range_start)
  test("bad admin pattern is refused with a reason", async () => {
    const r = await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
      token: W.ownerToken,
      body: { provider: { provider: "fake" }, patterns: [{ regex: "(" }] },
    });
    assert.equal(r.status, 400);
  });
  // @relation(REQ-F-022, scope=range_end)
});
// @relation(REQ-F-023, scope=range_end)

// @relation(REQ-F-039, scope=range_start)
describe("remote wipe", () => {
  test("a device key's phone: wipe revokes the key, so every route refuses it (token, sync, REST)", async () => {
    const key = (
      await h.call("POST", "/api/api-keys", {
        token: W.ownerToken,
        body: { name: "lost phone", scopes: ["tenant.read", "event.read", "lead.capture", "lead.read"] },
      })
    ).json.key as string;
    const d = new TestDevice();
    await d.send(h, key, [d.create(W.eventId)]);
    assert.equal((await h.call("GET", `/api/sync/token?device=${d.id}`, { token: key })).status, 200);
    assert.equal((await h.call("POST", `/api/devices/${d.id}/wipe`, { token: W.ownerToken })).status, 200);
    assert.equal((await h.call("GET", `/api/sync/token?device=${d.id}`, { token: key })).status, 401);
    assert.equal(
      (await h.call("GET", "/api/sync/token?device=other1", { token: key })).status,
      401,
      "not even with another device id",
    );
    assert.equal((await d.send(h, key, [d.create(W.eventId)])).status, 401);
    assert.equal((await h.call("GET", "/api/leads", { token: key })).status, 401);
    const audit = (await h.call("GET", `/api/audit?entity=device&entityId=${d.id}`, { token: W.ownerToken }))
      .json as any[];
    assert.ok(audit.find((a) => a.action === "device.wipe_requested" && a.diff.revokedApiKey));
  });

  test("a user's phone: token and uploads answer 410; only that login acknowledges; the token needs a device id", async () => {
    const email = `wipe-${randomUUID().slice(0, 6)}@upload.test`;
    await h.call("POST", "/api/members", {
      token: W.ownerToken,
      body: { email, role: "booth_staff", eventScopes: [W.eventId] },
    });
    const staff = await h.login(email, false);
    const d = new TestDevice();
    await d.send(h, staff, [d.create(W.eventId)]);
    assert.equal(
      (await h.call("GET", "/api/sync/token", { token: staff })).status,
      400,
      "no token without a device id",
    );
    assert.equal(
      (await h.call("POST", `/api/devices/${d.id}/wipe`, { token: W.deviceKey })).status,
      403,
      "only admins wipe another login's device",
    );
    assert.equal((await h.call("POST", `/api/devices/${d.id}/wipe`, { token: W.ownerToken })).status, 200);
    // another principal touching the wiped device id does not acknowledge the wipe
    assert.equal((await h.call("GET", `/api/sync/token?device=${d.id}`, { token: W.ownerToken })).status, 410);
    assert.equal(
      (await h.call("GET", "/api/devices", { token: W.ownerToken })).json.find((x: any) => x.id === d.id).wipedAt,
      null,
    );
    assert.equal(
      (await d.send(h, staff, [d.create(W.eventId)])).status,
      410,
      "uploads from a wiped device are refused",
    );
    const r = await h.call("GET", `/api/sync/token?device=${d.id}`, { token: staff });
    assert.deepEqual([r.status, r.json.wipe], [410, true]);
    assert.ok(
      (await h.call("GET", "/api/devices", { token: W.ownerToken })).json.find((x: any) => x.id === d.id).wipedAt,
    );
  });

  test("a device id belongs to the login that registered it (no takeover, no spoofed writer)", async () => {
    const d = new TestDevice();
    await d.send(h, W.deviceKey, [d.create(W.eventId)]);
    const imposter = new TestDevice(d.id);
    assert.equal((await imposter.send(h, W.ownerToken, [imposter.create(W.eventId)])).status, 403);
    assert.equal(
      (await h.call("GET", "/api/devices", { token: W.ownerToken })).json
        .find((x: any) => x.id === d.id)
        .principal.startsWith("apikey:"),
      true,
    );
  });
});
// @relation(REQ-F-039, scope=range_end)

// @relation(REQ-NF-002, scope=range_start)
describe("sync throughput (local, unshaped link)", () => {
  // @relation(TST-050, REQ-NF-002, scope=range_start)
  test("500 queued leads upload in one batch; payload size and server time recorded", async () => {
    const app = await simApp(h, W.ownerToken, syncDb);
    for (let i = 0; i < 500; i++)
      await app.repo.create({
        eventId: W.eventId,
        source: "manual",
        capturedBy: "load",
        contact: { lastName: `Load${i}`, company: "Throughput AG", email: `l${i}@load.test` },
      });
    const batch = (await app.db.getCrudBatch(500))!;
    const bytes = JSON.stringify(batch.crud).length;
    const t0 = performance.now();
    const res = await app.uploader.drain();
    const ms = performance.now() - t0;
    assert.equal(
      res.reduce((n, r) => n + r.applied, 0),
      500,
    );
    // 10 Mbit/s for the payload + one 100 ms round trip per batch, plus the measured server time
    const shapedEstimateS = (bytes * 8) / 10_000_000 + res.length * 0.1 + ms / 1000;
    console.log(
      JSON.stringify({
        // the measurement record names its test case
        // @relation(skip, scope=range_start)
        tst: "TST-050",
        // @relation(skip, scope=range_end)
        leads: 500,
        requests: res.length,
        payloadBytes: bytes,
        serverMs: Math.round(ms),
        shapedEstimateS: Number(shapedEstimateS.toFixed(2)),
      }),
    );
    assert.ok(shapedEstimateS < 120, `estimated ${shapedEstimateS.toFixed(1)} s on a 10 Mbit/s, 100 ms RTT link`);
    app.close();
  });
  // @relation(TST-050, REQ-NF-002, scope=range_end)
});
// @relation(REQ-NF-002, scope=range_end)

// @relation(REQ-NF-047, scope=range_start)
test("HLC encoding is shared by device and server", () => {
  assert.equal(encodeHlc({ wall: 1, counter: 2, node: "server" }), "000000000000001.000002.server");
});
// @relation(REQ-NF-047, scope=range_end)
