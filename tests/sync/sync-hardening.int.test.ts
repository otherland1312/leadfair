// @relation(REQ-NF-043, REQ-NF-047, REQ-F-023, REQ-F-035, REQ-F-037, REQ-F-022, scope=file)
// Security and correctness regression tests for the offline sync path against the real API,
// Postgres (RLS forced) and graphile-worker.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import { encodeHlc } from "@leadfair/sync-core";
import { parkedLeads } from "@leadfair/capture-core";
import { MockExtractor, type Extractor } from "@leadfair/extraction";
import { harness, demoEvent, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp } from "../helpers/device.ts";
import { badgeRuntime } from "../../apps/api/src/sync/badge.ts";
import { MAX_BODY_BYTES } from "../../apps/api/src/sync/routes.ts";

let h: Harness;
let W: Awaited<ReturnType<Harness["workspace"]>>;
let syncDb: SyncSource;
let srv: http.Server;
let port = 0;
const hits: { url: string; auth?: string }[] = [];

// the extraction race: an extraction that waits until the test releases it
let releaseExtract: () => void = () => {};
let extractStarted: () => void = () => {};
// (extractor interface: extract(input) returns a full ExtractionResult; built on the mock's shape)
const mockShape = new MockExtractor(0);
const gatedExtractor: Extractor = {
  async extract(input) {
    extractStarted();
    await new Promise<void>((r) => (releaseExtract = r));
    const base = await mockShape.extract(input);
    return {
      ...base,
      fields: { lastName: "Extracted", company: "Ext AG", email: "ocr@wrong.example" },
      provenance: { model: "mock", route: "mock", region: "eu", promptVersion: "x" },
    };
  },
  extractCard(image) {
    return this.extract({ image });
  },
};

before(async () => {
  h = await harness({ extractor: gatedExtractor });
  W = await h.workspace("Review");
  syncDb = await openSyncSource();
  srv = http.createServer((req, res) => {
    hits.push({ url: req.url!, auth: req.headers.authorization });
    if (req.url!.startsWith("/redir")) {
      res.writeHead(302, { location: `http://127.0.0.1:${port}/internal/secret` });
      return res.end();
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ AccessKeyId: "ASIA-INTERNAL-ONLY", SecretAccessKey: "internal-secret-value" }));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  port = (srv.address() as { port: number }).port;
});
after(async () => {
  srv?.close();
  await syncDb?.end();
  await h?.stop();
});

const leads = async (tok = W.ownerToken) => (await h.call("GET", "/api/leads", { token: tok })).json as any[];
const member = async (role: string, eventScopes: string[] | null = [W.eventId]) => {
  const email = `${role}-${randomUUID().slice(0, 6)}@review.test`;
  assert.equal(
    (await h.call("POST", "/api/members", { token: W.ownerToken, body: { email, role, eventScopes } })).status,
    201,
  );
  return h.login(email, role === "owner" || role === "admin");
};

// @relation(REQ-NF-043, scope=range_start)
describe("badge provider credentials and egress", () => {
  test("env: references are refused; badge config needs admin + MFA; secrets are write-only", async () => {
    const manager = await member("event_manager");
    const env = {
      provider: {
        provider: "http",
        urlTemplate: `http://127.0.0.1:${port}/x?id={id}`,
        tokenRef: "env:DATABASE_ADMIN_URL",
        fieldMap: { company: "SecretAccessKey" },
      },
    };
    assert.equal(
      (
        await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
          token: manager,
          body: { provider: { provider: "fake" } },
        })
      ).status,
      403,
      "event managers cannot configure providers",
    );
    assert.equal(
      (await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, { token: W.ownerToken, body: env })).status,
      400,
      "env references are invalid",
    );
    const noMfa = await h.login(W.ownerEmail, false);
    assert.equal(
      (await h.call("PUT", "/api/secrets/x", { token: noMfa, body: { value: "v", allowedHost: "a.example" } })).status,
      403,
      "MFA required",
    );
    assert.equal(
      (
        await h.call("PUT", "/api/secrets/pretix", {
          token: W.ownerToken,
          body: { value: "s3cret-token", allowedHost: "pretix.example" },
        })
      ).status,
      200,
    );
    const list = await h.call("GET", "/api/secrets", { token: W.ownerToken });
    assert.ok(!list.text.includes("s3cret-token"));
    const raw = await h.db.read(W.tenantId, (q) =>
      q.query("select ciphertext from tenant_secret where name = 'pretix'"),
    );
    assert.ok(!Buffer.from(raw.rows[0].ciphertext).toString("latin1").includes("s3cret-token"), "stored encrypted");
  });

  test("a secret goes only to its host; loopback, redirects and raw JSON never reach a lead", async () => {
    badgeRuntime.egress = { allowHttp: true }; // like a dev server; private targets stay refused
    try {
      await h.call("PUT", "/api/secrets/lookup", {
        token: W.ownerToken,
        body: { value: "lookup-token", allowedHost: "127.0.0.1" },
      });
      const ev = (
        await h.call("POST", "/api/events", {
          token: W.ownerToken,
          body: { slug: `ssrf-${randomUUID().slice(0, 6)}`, name: "SSRF", questionnaire: demoEvent.questionnaire },
        })
      ).json.id;
      const put = await h.call("PUT", `/api/events/${ev}/badge-provider`, {
        token: W.ownerToken,
        body: {
          provider: {
            provider: "http",
            urlTemplate: `http://127.0.0.1:${port}/redir?id={id}`,
            tokenRef: "secret:lookup",
            fieldMap: { company: "SecretAccessKey", jobTitle: "AccessKeyId" },
          },
        },
      });
      assert.equal(put.status, 200, put.text);
      const d = new TestDevice();
      const m = d.create(ev, { source: "badge", rawQr: "BADGE-12345" });
      assert.equal((await d.send(h, W.deviceKey, [m])).status, 200);
      const scan = await h.until(async () =>
        ((await h.call("GET", `/api/badge-scans?event=${ev}`, { token: W.ownerToken })).json as any[]).find(
          (s) => s.leadId === m.id && s.attempts >= 1,
        ),
      );
      assert.equal(hits.length, 0, "the internal server was never contacted");
      assert.doesNotMatch(
        String(scan.lastError),
        /127\.0\.0\.1|internal|refused|ECONN/,
        "no provider or network detail leaks",
      );
      const l = (await leads()).find((x) => x.id === m.id);
      assert.equal(l.contact.company, undefined);
    } finally {
      delete badgeRuntime.egress;
    }
  });

  test("a catastrophic pattern is refused at save time and never runs in the sync request", async () => {
    const ev = (
      await h.call("POST", "/api/events", {
        token: W.ownerToken,
        body: { slug: `redos-${randomUUID().slice(0, 6)}`, name: "ReDoS", questionnaire: demoEvent.questionnaire },
      })
    ).json.id;
    const r = await h.call("PUT", `/api/events/${ev}/badge-provider`, {
      token: W.ownerToken,
      body: { provider: { provider: "fake" }, patterns: [{ regex: "(a+)+b" }] },
    });
    assert.equal(r.status, 400);
    await h.call("PUT", `/api/events/${ev}/badge-provider`, {
      token: W.ownerToken,
      body: { provider: { provider: "fake" } },
    });
    // even a slow pattern smuggled into the row cannot block the request: decoding runs in the job, time-limited
    await h.db.command({ tenantId: W.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "update badge_provider_config set config = jsonb_set(config, '{patterns}', '[{\"regex\":\"(a+)+b\"}]') where event_id = $1",
        [ev],
      ),
    );
    const d = new TestDevice();
    const t0 = performance.now();
    const res = await d.send(h, W.deviceKey, [d.create(ev, { source: "badge", rawQr: "a".repeat(40) + "!" })]);
    assert.equal(res.status, 200);
    assert.ok(performance.now() - t0 < 1000, `request took ${Math.round(performance.now() - t0)} ms`);
  });
});
// @relation(REQ-NF-043, scope=range_end)

// @relation(REQ-NF-043, scope=range_start)
describe("write authorisation", () => {
  test("a duplicate eventId patch cannot move a lead into an event outside the scope", async () => {
    const evB = (
      await h.call("POST", "/api/events", {
        token: W.ownerToken,
        body: { slug: `b-${randomUUID().slice(0, 6)}`, name: "Secret B", questionnaire: demoEvent.questionnaire },
      })
    ).json.id;
    const booth = await member("booth_staff");
    const d = new TestDevice();
    const m = d.create(W.eventId, { contact: { lastName: "Smuggled" } });
    m.patches.push({ path: "eventId", value: evB, hlc: d.hlc.now(), base: null });
    const r = await d.send(h, booth, [m]);
    assert.equal(r.json.rejected[0].code, "invalid");
    assert.equal(
      (await leads()).find((x) => x.id === m.id),
      undefined,
    );
  });

  test("booth staff cannot overwrite or tombstone a teammate's lead; managers can; attribution is the login", async () => {
    const alice = await member("booth_staff");
    const mallory = await member("booth_staff");
    const manager = await member("event_manager");
    const da = new TestDevice();
    const m = da.create(W.eventId, { contact: { lastName: "AliceLead", email: "x@y.de" } });
    await da.send(h, alice, [m]);
    const dm = new TestDevice();
    const r = await dm.send(h, mallory, [
      dm.edit(m.id, { "contact.email": "attacker@evil.test", deletedAt: new Date().toISOString() }),
    ]);
    assert.equal(r.json.rejected[0].code, "forbidden");
    const row = (await leads()).find((x) => x.id === m.id);
    assert.equal(row.contact.email, "x@y.de");
    assert.notEqual(row.capturedBy, "booth", "capturedBy comes from the login, not the device");
    assert.equal(
      (await h.call("GET", "/api/leads", { token: mallory })).json.find((x: any) => x.id === m.id),
      undefined,
      "REST: booth staff read their own leads",
    );
    const dmg = new TestDevice();
    assert.equal((await dmg.send(h, manager, [dmg.edit(m.id, { notes: "manager note" })])).json.applied.length, 1);
  });
});
// @relation(REQ-NF-043, scope=range_end)

// @relation(REQ-NF-047, scope=range_start)
describe("clock and abuse limits", () => {
  test("forged future 'server' stamps are refused and never move another tenant's clock", async () => {
    const W2 = await h.workspace("Review2");
    const d = new TestDevice();
    const m = d.create(W.eventId);
    m.patches.push({
      path: "notes",
      value: "pinned",
      hlc: encodeHlc({ wall: Date.now() + 5 * 60_000, counter: 999_999, node: "server" }),
      base: null,
    });
    const r = await d.send(h, W.deviceKey, [m]);
    assert.equal(r.json.rejected[0].code, "invalid", "HLC from another node");
    const ahead = new TestDevice();
    const m2 = ahead.create(W.eventId);
    m2.patches = m2.patches.map((p) => ({
      ...p,
      hlc: encodeHlc({ wall: Date.now() + 5 * 60_000, counter: 0, node: ahead.id }),
    }));
    assert.equal((await ahead.send(h, W.deviceKey, [m2])).json.applied.length, 1, "inside the budget it is accepted");
    const d2 = new TestDevice();
    const r2 = await d2.send(h, W2.deviceKey, [d2.create(W2.eventId)]);
    assert.ok(
      Number(r2.json.hlc.slice(0, 15)) - Date.now() < 2000,
      "the server HLC of other tenants stays at server time",
    );
  });

  test("rate limit per login (rotating device ids does not help); body cap without Content-Length; no card images in conflict_log", async () => {
    // 40 at once: one after another they no longer outrun the refill (5/s), since an upload waits for the sync feed
    // (0.1-0.3 s each); the burst of 20 per login is the limit under test
    const statuses = await Promise.all(
      Array.from({ length: 40 }, async () => {
        const d = new TestDevice();
        return (await d.send(h, W.deviceKey, [d.create(W.eventId)])).status;
      }),
    );
    const limited = statuses.filter((s) => s === 429).length;
    assert.ok(limited > 0, "rotating device ids is throttled per login");
    await new Promise((r) => setTimeout(r, 4500)); // refill the per-login bucket
    const d = new TestDevice();
    const body = JSON.stringify({
      device_id: d.id,
      mutations: [d.create(W.eventId)],
      pad: "x".repeat(MAX_BODY_BYTES + 10),
    });
    const res = await h.app.request("/api/sync/mutations", {
      method: "POST",
      headers: { authorization: `Bearer ${W.ownerToken}`, "content-type": "application/json" },
      body: new Blob([body]).stream(),
      duplex: "half",
    } as RequestInit);
    assert.equal(res.status, 413);
    const a = new TestDevice();
    const b = new TestDevice();
    const c = a.create(W.eventId);
    await a.send(h, W.ownerToken, [c]);
    const img = (n: string) => `data:image/jpeg;base64,${n.repeat(5000)}`;
    await a.send(h, W.ownerToken, [a.edit(c.id, { cardImage: img("A") })]);
    await new Promise((r) => setTimeout(r, 5));
    await b.send(h, W.ownerToken, [b.edit(c.id, { cardImage: img("B") })]);
    const log = await h.db.read(W.tenantId, (q) =>
      q.query("select losing_value from conflict_log where entity_id = $1 and field = 'cardImage'", [c.id]),
    );
    assert.equal(log.rows.length, 1);
    assert.deepEqual(Object.keys(log.rows[0].losing_value).sort(), ["bytes", "sha256"], "a hash, not the image");
  });
});
// @relation(REQ-NF-047, scope=range_end)

// @relation(REQ-F-035, REQ-NF-001, scope=range_start)
describe("the upload path never blocks or loses", () => {
  test("a NUL character rejects that one mutation; the good lead and the queue go through", async () => {
    const d = new TestDevice();
    const good = d.create(W.eventId, { contact: { lastName: "Good" } });
    const bad = d.create(W.eventId, { contact: { lastName: "Bad" } });
    bad.patches.push({ path: "notes", value: "abc\u0000def", hlc: d.hlc.now(), base: null });
    const r = await d.send(h, W.deviceKey, [good, bad]);
    assert.equal(r.status, 200);
    assert.deepEqual(
      r.json.rejected.map((x: any) => [x.id, x.code]),
      [[bad.id, "invalid"]],
    );
    assert.ok((await leads()).find((l) => l.id === good.id));
    const app = await simApp(h, W.deviceKey, syncDb);
    await app.repo.create({ eventId: W.eventId, source: "qr", capturedBy: "x", rawQr: "BIN\u0000PAYLOAD" });
    await app.repo.create({ eventId: W.eventId, source: "manual", capturedBy: "x", contact: { lastName: "Behind" } });
    await app.uploader.drain();
    assert.equal(app.db.queueLength(), 0, "the queue is not stuck");
    assert.equal((await app.db.getAll("SELECT code FROM sync_issues")).length, 1, "the bad one is kept, visible");
    app.close();
  });

  test("device clock +30 min, offline create + edits: notes and company arrive", async () => {
    const app = await simApp(h, W.deviceKey, syncDb, { clock: { now: () => Date.now() + 30 * 60_000 } });
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "x",
      contact: { lastName: "Skew" },
    });
    await app.repo.setNotes(id, "important note");
    await app.repo.updateContact(id, { company: "Skew AG" });
    await app.uploader.drain();
    const server = (await leads()).find((l) => l.id === id);
    assert.deepEqual([server.notes, server.contact.company], ["important note", "Skew AG"]);
    assert.equal((await app.db.getAll("SELECT * FROM sync_issues")).length, 0);
    app.close();
  });

  test("a lead the server refused stays visible (parked) on the phone after the download", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const lost = await app.repo.create({
      eventId: "0193a6c0-0000-7000-8000-00000000dead",
      source: "manual",
      capturedBy: "x",
      contact: { lastName: "Rejected" },
    });
    await app.uploader.drain();
    assert.ok(await app.download());
    assert.equal(await app.repo.get(lost), null);
    const parked = await parkedLeads(app.repo);
    assert.deepEqual(
      parked.map((p) => [p.leadId, p.code, p.row.last_name]),
      [[lost, "unknown_event", "Rejected"]],
    );
    app.close();
  });
});
// @relation(REQ-F-035, REQ-NF-001, scope=range_end)

// @relation(REQ-F-037, scope=range_start)
describe("background jobs never overwrite device edits", () => {
  test("an e-mail typed while extraction runs survives it, and the CRM gets the e-mail", async () => {
    const started = new Promise<void>((r) => (extractStarted = r));
    const d = new TestDevice();
    const m = d.create(W.eventId, {
      source: "card",
      answers: { interest: ["Drives"], followup: "Call" },
      completed: true,
    });
    m.patches.push({ path: "cardImage", value: "data:image/jpeg;base64,AAAA", hlc: d.hlc.now(), base: null });
    assert.equal((await d.send(h, W.ownerToken, [m])).status, 200);
    await started;
    const e = await d.send(h, W.ownerToken, [d.edit(m.id, { "contact.email": "typed@visitor.de" })]);
    assert.equal(e.json.applied.length, 1);
    releaseExtract();
    await h.until(async () => (await leads()).find((l) => l.id === m.id)?.sync.status === "synced", 20_000);
    const row = (await leads()).find((l) => l.id === m.id);
    assert.equal(row.contact.email, "typed@visitor.de", "the typed e-mail wins over the extraction");
    assert.equal(row.contact.lastName, "Extracted", "empty fields are filled");
    const crm = [...h.fakeCrm(W.tenantId).contacts.values()].find((c: any) => c.lastName === "Extracted") as any;
    assert.equal(crm?.email, "typed@visitor.de");
  });

  test("an edit after the CRM push is pushed again (synced leads are not frozen silently)", async () => {
    const d = new TestDevice();
    const m = d.create(W.eventId, {
      contact: { lastName: "Repush", company: "First AG" },
      answers: { interest: ["Drives"], followup: "Call" },
      completed: true,
    });
    await d.send(h, W.ownerToken, [m]);
    await h.until(async () => (await leads()).find((l) => l.id === m.id)?.sync.status === "synced");
    await d.send(h, W.ownerToken, [d.edit(m.id, { "contact.email": "later@repush.de" })]);
    await h.until(async () => {
      const c = [...h.fakeCrm(W.tenantId).contacts.values()].find((x: any) => x.lastName === "Repush") as any;
      return c?.email === "later@repush.de";
    }, 20_000);
  });
});
// @relation(REQ-F-037, scope=range_end)

test("erasing a lead also erases its conflict_log copies", async () => {
  const a = new TestDevice();
  const b = new TestDevice();
  const c = a.create(W.eventId);
  await a.send(h, W.ownerToken, [c]);
  await a.send(h, W.ownerToken, [a.edit(c.id, { notes: "one" })]);
  await new Promise((r) => setTimeout(r, 5));
  await b.send(h, W.ownerToken, [b.edit(c.id, { notes: "two" })]);
  const n = async () =>
    (
      await h.db.read(W.tenantId, (q) =>
        q.query("select count(*)::int as n from conflict_log where entity_id = $1", [c.id]),
      )
    ).rows[0].n;
  assert.equal(await n(), 1);
  await h.db.command({ tenantId: W.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
    await tx.q("delete from lead_sync where lead_id = $1", [c.id]);
    await tx.q("delete from lead where id = $1", [c.id]);
  });
  assert.equal(await n(), 0);
});

// @relation(REQ-NF-047, scope=range_start)
test("sync token carries issuer and device id", async () => {
  const r = await syncTokenFor(h, W.deviceKey);
  const claims = JSON.parse(Buffer.from(r.json.token.split(".")[1], "base64url").toString());
  assert.equal(claims.iss, "leadfair-api");
  assert.match(claims.did, /^t[0-9a-f]{15}$/);
  assert.ok(claims.exp - claims.iat <= 300);
});
// @relation(REQ-NF-047, scope=range_end)
