// @relation(REQ-F-024, REQ-F-026, REQ-F-035, REQ-F-037, REQ-F-040, REQ-NF-023, scope=file)
// Unit tests of the capture app logic against a real SQLite (node:sqlite) with PowerSync's
// upload-queue semantics. quick scan, manual entry, offline,
// status per lead, score on device, i18n catalogue.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Questionnaire } from "@leadfair/domain";
import { HlcSource, type MutationBatch } from "@leadfair/sync-core";
import { openDevice, type Device } from "./device.ts";
import { LeadRepo, answersOf, displayScore } from "./repo.ts";
import { Backoff, HttpError, UploadDeferred, Uploader, crudToMutation, syncClock } from "./upload.ts";
import { BannerTracker, buildList, counters, leadStatus } from "./status.ts";
import { QuickScan } from "./scan.ts";
import { pickLang, pseudo } from "./i18n.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";
import { MemoryServer } from "./testing/memory-server.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const Q: Questionnaire = {
  id: "q",
  title: "Booth",
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["Drives", "Software"], required: true },
    { id: "timeline", label: "Timeline", type: "single", options: ["< 3 months", "later"], important: true },
    { id: "budget", label: "Budget?", type: "boolean", showIf: [{ question: "timeline", equals: "< 3 months" }] },
  ],
  scoreRules: [
    { question: "timeline", equals: "< 3 months", points: 40 },
    { question: "budget", equals: true, points: 30 },
  ],
};

let t0 = Date.parse("2026-11-27T09:00:00Z");
const clock = { now: () => t0 };
const rnd = (n: number) => new Uint8Array(randomBytes(n));

async function setup(path?: string): Promise<{ db: SqliteLocalDb; device: Device; repo: LeadRepo }> {
  const db = new SqliteLocalDb(path);
  const device = await openDevice(db, { clock, random: rnd });
  return { db, device, repo: new LeadRepo(device) };
}

// @relation(REQ-F-026, REQ-F-035, scope=range_start)
describe("lead repository (offline, local SQLite)", () => {
  test("manual entry creates a lead with source=manual, offline, and queues one upload entry", async () => {
    const { db, repo } = await setup();
    const id = await repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Max", lastName: "Muster", email: "max@muster.de" },
    });
    const row = (await repo.get(id))!;
    assert.equal(row.source, "manual");
    assert.equal(row.last_name, "Muster");
    assert.equal(db.queueLength(), 1);
    const batch = (await db.getCrudBatch(10))!;
    const m = crudToMutation(batch.crud[0]!)!;
    assert.equal(m.id, id);
    assert.deepEqual(
      m.patches.map((p) => p.path).sort(),
      [
        "capturedAt",
        "capturedBy",
        "contact.email",
        "contact.firstName",
        "contact.lastName",
        "eventId",
        "source",
        "status",
      ].sort(),
    );
  });

  test("each edit is one queued patch set with only the changed paths and fresh HLCs", async () => {
    const { db, repo } = await setup();
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "jonas" });
    await repo.setAnswer(id, "interest", ["Drives"]);
    await repo.setAnswer(id, "interest", ["Drives"]); // no change -> no entry
    await repo.updateContact(id, { company: "Kessler" });
    const batch = (await db.getCrudBatch(10))!;
    const muts = batch.crud.map(crudToMutation);
    assert.equal(muts.length, 3);
    assert.deepEqual(
      muts[1]!.patches.map((p) => [p.path, p.value]),
      [["answers.interest", ["Drives"]]],
    );
    assert.deepEqual(
      muts[2]!.patches.map((p) => [p.path, p.value]),
      [["contact.company", "Kessler"]],
    );
    const hlcs = muts.flatMap((m) => m!.patches.map((p) => p.hlc));
    assert.equal(new Set(hlcs).size, hlcs.length, "every stamp is unique");
  });

  // @relation(REQ-F-035, scope=range_start)
  test("data survives an app kill: reopen the same file, lead, queue and HLC are still there", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lc-"));
    try {
      const file = join(dir, "local.db");
      const a = await setup(file);
      const id = await a.repo.create({
        eventId: EVENT,
        source: "qr",
        capturedBy: "jonas",
        rawQr: "BEGIN:VCARD\nFN:A B\nEND:VCARD",
      });
      const lastHlc = a.device.hlc.state();
      a.db.close(); // "kill"
      const b = await setup(file);
      assert.equal(b.device.id, a.device.id);
      assert.ok((await b.repo.get(id))?.raw_qr);
      assert.equal(b.db.queueLength(), 1);
      assert.ok(b.device.hlc.state().wall >= lastHlc.wall, "HLC never goes back after restart");
      b.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  // @relation(REQ-F-035, scope=range_end)

  // @relation(REQ-F-012, scope=range_start)
  test("complete() enforces required answers; hidden questions never block", async () => {
    const { repo } = await setup();
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    assert.deepEqual((await repo.complete(id, Q)).missingRequired, ["interest"]);
    assert.equal((await repo.get(id))!.completed_at, null);
    await repo.setAnswer(id, "interest", ["Software"]);
    assert.equal((await repo.complete(id, Q)).canComplete, true);
    assert.ok((await repo.get(id))!.completed_at);
  });
  // @relation(REQ-F-012, scope=range_end)

  // @relation(REQ-F-040, scope=range_start)
  test("the device shows the same rule score the server computes", async () => {
    const { repo } = await setup();
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    await repo.setAnswer(id, "timeline", "< 3 months");
    await repo.setAnswer(id, "budget", true);
    const row = (await repo.get(id))!;
    assert.deepEqual(answersOf(row), { timeline: "< 3 months", budget: true });
    assert.equal(displayScore(Q, row, true), 70);
    assert.equal(displayScore(Q, { ...row, score: 55 }, false), 55, "server value wins once synced");
  });
  // @relation(REQ-F-040, scope=range_end)
});
// @relation(REQ-F-026, REQ-F-035, scope=range_end)

// @relation(REQ-F-024, scope=range_start)
describe("quick scan loop", () => {
  // @relation(US-201-AC3, scope=range_start)
  test("vCard, badge id, card photo; duplicates warn; unreadable twice offers manual entry", async () => {
    let now = 0;
    const { repo } = await setup();
    const qs = new QuickScan(repo, { eventId: EVENT, capturedBy: "jonas", now: () => now });
    const v = await qs.code("BEGIN:VCARD\nN:Becker;Anna\nORG:Kessler\nEMAIL:a@k.de\nEND:VCARD", "qr");
    assert.equal(v?.kind, "captured");
    assert.equal(v?.kind === "captured" && v.name, "Anna Becker");
    assert.equal(
      await qs.code("BEGIN:VCARD\nN:Becker;Anna\nORG:Kessler\nEMAIL:a@k.de\nEND:VCARD", "qr"),
      null,
      "same code held in frame is ignored",
    );
    now += 5000;
    assert.equal(
      (await qs.code("BEGIN:VCARD\nN:Becker;Anna\nORG:Kessler\nEMAIL:a@k.de\nEND:VCARD", "qr"))?.kind,
      "duplicate",
    );
    const b = await qs.code("LC-1001", "badge");
    assert.equal(b?.kind, "badge_queued");
    assert.equal((await repo.get((b as { leadId: string }).leadId))!.source, "badge");
    assert.equal((await qs.code("LC-1002", "qr"))?.kind, "unreadable", "a bare id in QR mode is not a contact");
    const u2 = await qs.card(null);
    assert.equal(u2.kind === "unreadable" && u2.offerManual, true);
    const c = await qs.card("data:image/jpeg;base64,/9j/AAAA");
    assert.equal(c.kind, "card_saved");
    await qs.undo((c as { leadId: string }).leadId);
    assert.equal((await repo.list(EVENT)).length, 2, "undo removes the capture");
  });
  // @relation(US-201-AC3, scope=range_end)

  // @relation(REQ-F-024, scope=range_start)
  test("throughput: 40 badge scans are all stored, none dropped, far above 20/min", async () => {
    let now = 0;
    const { repo } = await setup();
    const qs = new QuickScan(repo, { eventId: EVENT, capturedBy: "jonas", now: () => now });
    const started = performance.now();
    for (let i = 0; i < 40; i++) {
      now += 3000;
      assert.equal((await qs.code(`LC-${2000 + i}`, "badge"))?.kind, "badge_queued");
    }
    const perScanMs = (performance.now() - started) / 40;
    assert.equal((await repo.list(EVENT)).length, 40);
    assert.ok(perScanMs < 150, `local store cost per scan ${perScanMs.toFixed(1)} ms (budget for the 2 s loop)`);
  });
  // @relation(REQ-F-024, scope=range_end)
});
// @relation(REQ-F-024, scope=range_end)

// @relation(REQ-F-037, scope=range_start)
describe("upload path and status per lead", () => {
  test("local -> queued -> synced -> In CRM, driven by the queue and downloaded server state", async () => {
    const { db, device, repo } = await setup();
    const server = new MemoryServer({ clock, questionnaire: Q });
    const up = new Uploader(device, server.api());
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "jonas" });
    const st = async () =>
      leadStatus((await repo.get(id))!, {
        pending: await db.pendingIds("leads"),
        uploading: new Set(),
        issues: new Set(),
      });
    assert.equal(await st(), "local");
    await repo.setAnswer(id, "interest", ["Drives"]);
    await repo.complete(id, Q);
    assert.equal(await st(), "queued");
    const results = await up.drain();
    assert.equal(
      results.reduce((n, r) => n + r.applied, 0),
      3,
    );
    assert.ok(db.applyCheckpoint("leads", server.checkpoint()));
    assert.equal(await st(), "synced");
    assert.equal(server.records.get(id)!.lead.status, "captured");
    server.markInCrm(id);
    db.applyCheckpoint("leads", server.checkpoint());
    assert.equal(await st(), "crm");
  });

  test("a checkpoint never overwrites local edits that are still queued", async () => {
    const { db, device, repo } = await setup();
    const server = new MemoryServer({ clock });
    const id = await repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "jonas",
      contact: { lastName: "Old" },
    });
    await new Uploader(device, server.api()).drain();
    db.applyCheckpoint("leads", server.checkpoint());
    await repo.updateContact(id, { lastName: "New" });
    assert.equal(db.applyCheckpoint("leads", server.checkpoint()), false);
    assert.equal((await repo.get(id))!.last_name, "New");
  });

  test("network failure keeps the batch queued and backs off with jitter; retry delivers exactly once", async () => {
    const { db, device, repo } = await setup();
    const server = new MemoryServer({ clock });
    let fail = 2;
    const api = {
      postMutations: async (b: MutationBatch) => {
        if (fail-- > 0) throw new Error("ECONNRESET");
        return server.handle(b);
      },
    };
    const backoff = new Backoff({ baseMs: 1000, maxMs: 60_000, random: () => 0.999 });
    const up = new Uploader(device, api, { backoff });
    await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    const d1 = await up.uploadOnce().catch((e) => e);
    const d2 = await up.uploadOnce().catch((e) => e);
    assert.ok(d1 instanceof UploadDeferred && d2 instanceof UploadDeferred);
    assert.ok(
      d1.delayMs <= 1000 && d2.delayMs > 1000 && d2.delayMs <= 2000,
      `exponential: ${d1.delayMs}, ${d2.delayMs}`,
    );
    assert.equal(db.queueLength(), 1);
    await up.drain();
    assert.equal(db.queueLength(), 0);
    assert.equal(server.records.size, 1);
    assert.equal(backoff.attempts, 0, "backoff resets after success");
  });

  test("a permanently refused mutation is kept in sync_issues with its payload and shows Fix", async () => {
    const { db, device, repo } = await setup();
    const api = {
      postMutations: async () => {
        throw new HttpError(403, "outside your event scope");
      },
    };
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    await new Uploader(device, api).uploadOnce();
    assert.equal(db.queueLength(), 0, "queue is not blocked");
    const issues = await db.getAll<{ lead_id: string; code: string; payload: string }>("SELECT * FROM sync_issues");
    assert.equal(issues[0]!.lead_id, id);
    assert.equal(issues[0]!.code, "http_403");
    assert.equal(JSON.parse(issues[0]!.payload).id, id, "the data is kept on the phone");
    assert.equal(
      leadStatus((await repo.get(id))!, { pending: new Set(), uploading: new Set(), issues: new Set([id]) }),
      "error",
    );
  });

  // @relation(REQ-NF-047, scope=range_start)
  test("the device learns its clock offset from the server and re-stamps refused future HLCs", async () => {
    const { device, repo } = await setup();
    device.hlc.setOffset(20 * 60_000); // device clock 20 min ahead and not yet corrected
    const server = new MemoryServer({ clock });
    await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    const up = new Uploader(device, server.api());
    const r = await up.uploadOnce();
    assert.equal(r?.applied, 1, "applied after one re-stamp");
    assert.ok(Math.abs(device.hlc.offset) < 3000, `offset corrected to ${device.hlc.offset}`);
    await syncClock(device, clock.now() + 4 * 60_000, clock.now(), clock.now());
    assert.equal(device.hlc.offset, 4 * 60_000);
  });
  // @relation(REQ-NF-047, scope=range_end)

  test("byte budget: large card images are split across requests", async () => {
    const { db, device, repo } = await setup();
    const server = new MemoryServer({ clock });
    const img = `data:image/jpeg;base64,${"A".repeat(40_000)}`;
    for (let i = 0; i < 5; i++) await repo.create({ eventId: EVENT, source: "card", capturedBy: "x", cardImage: img });
    const up = new Uploader(device, server.api(), { maxBytes: 100_000 });
    const res = await up.drain();
    assert.ok(res.length >= 3, `${res.length} requests`);
    assert.equal(db.queueLength(), 0);
    assert.equal(server.records.size, 5);
  });
});
// @relation(REQ-F-037, scope=range_end)

// @relation(REQ-F-037, scope=range_start)
describe("list, counters and offline banner (flow c)", () => {
  test("needs-you rows are pinned on top; counters", async () => {
    const { db, repo } = await setup();
    const a = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    t0 += 1000;
    const b = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    const items = buildList(await repo.list(EVENT), Q, {
      pending: await db.pendingIds("leads"),
      uploading: new Set(),
      issues: new Set([a]),
    });
    assert.deepEqual(
      items.map((i) => i.row.id),
      [a, b],
    );
    assert.equal(items[1]!.missing, 1);
    assert.deepEqual(counters(items, new Date(t0).toISOString()), { today: 2, onPhone: 1, inCrm: 0 });
  });

  test("banner: offline only after 3 s, syncing i of n, back online for the toast time", () => {
    const b = new BannerTracker({ onlineShowMs: 2400 });
    assert.equal(b.update({ online: false, unsent: 7, uploading: false, needsYou: 0 }, 0).kind, "hidden");
    assert.equal(
      b.update({ online: false, unsent: 7, uploading: false, needsYou: 0 }, 2999).kind,
      "hidden",
      "no flicker below 3 s",
    );
    assert.deepEqual(b.update({ online: false, unsent: 7, uploading: false, needsYou: 0 }, 3000), {
      kind: "offline",
      unsent: 7,
    });
    assert.deepEqual(b.update({ online: true, unsent: 4, uploading: true, needsYou: 0 }, 4000), {
      kind: "syncing",
      done: 3,
      total: 7,
    });
    assert.deepEqual(b.update({ online: true, unsent: 0, uploading: false, needsYou: 0 }, 5000), {
      kind: "online",
      sent: 7,
    });
    assert.equal(b.update({ online: true, unsent: 0, uploading: false, needsYou: 0 }, 7500).kind, "hidden");
    assert.deepEqual(b.update({ online: true, unsent: 0, uploading: false, needsYou: 2 }, 8000), {
      kind: "needs",
      count: 2,
    });
  });
});
// @relation(REQ-F-037, scope=range_end)

// @relation(REQ-NF-023, scope=range_start)
describe("UI language helpers", () => {
  // catalogue completeness (EN/DE keys, placeholders) is tested in apps/mobile/src/i18n/i18n.test.ts
  test("OS locale pick and pseudo-locale", () => {
    assert.equal(pickLang(["fr-FR", "de-AT"]), "de");
    assert.match(pseudo("Hold {n}"), /^\[Höld \{n\}·+\]$/);
  });
});
// @relation(REQ-NF-023, scope=range_end)

// @relation(REQ-NF-047, scope=range_start)
test("HLC import sanity for the app bundle", () => {
  assert.ok(new HlcSource("d1", clock).now().endsWith(".d1"));
});
// @relation(REQ-NF-047, scope=range_end)

test("a CRM-only error does not jump to the top of the booth list; a refused change does", () => {
  const row = (id: string, crm_status: string | null, captured_at: string) =>
    ({ id, crm_status, captured_at, completed_at: captured_at }) as unknown as Parameters<typeof buildList>[0][number];
  const items = buildList(
    [
      row("old-crm", "error", "2027-04-19T09:00:00Z"),
      row("new", "synced", "2027-04-19T10:00:00Z"),
      row("refused", null, "2027-04-19T08:00:00Z"),
    ],
    null,
    { pending: new Set(), uploading: new Set(), issues: new Set(["refused"]) },
  );
  assert.deepEqual(
    items.map((i) => [i.row.id, i.needsYou]),
    [
      ["refused", true],
      ["new", false],
      ["old-crm", false],
    ],
  );
});
