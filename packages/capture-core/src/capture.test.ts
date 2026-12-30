// @relation(US-201, US-202, US-203, US-203b, US-204, US-212, US-214, scope=file)
// Capture logic on a real SQLite
// with PowerSync's upload-queue semantics, plus its edge cases: card files deleted, one failing capture
// never blocks the others, duplicates, undo races, provisional OCR. Device-side UI ACs run on the
// emulator (Maestro flows).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDevice, kvSet } from "./device.ts";
import { LeadRepo, contactOf } from "./repo.ts";
import { crudToMutation } from "./upload.ts";
import { QuickScan } from "./scan.ts";
import {
  CaptureFlow,
  LEAD_GRACE_MS,
  UndoStack,
  badgeLabel,
  classifyExtractError,
  lastMode,
  sameCardText,
  startMode,
  foregroundRoute,
  shouldOpenCameraOnEvent,
  cameraBack,
  type ExtractApi,
  type ExtractResponse,
} from "./capture.ts";
import { parseCardText, displayLine } from "./ocr-fields.ts";
import { quadIou } from "./geometry.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
let now = Date.parse("2026-11-28T09:00:00Z");
const clock = { now: () => now };

async function setup(
  o: { online?: boolean; api?: ExtractApi | null; readImage?: (u: string) => Promise<string | null> } = {},
) {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, { clock, random: (n) => new Uint8Array(randomBytes(n)) });
  const repo = new LeadRepo(device);
  const net = { online: o.online ?? true };
  const files = { released: [] as string[], deleted: [] as string[], swept: [] as string[][], wiped: 0 };
  const flow = new CaptureFlow({
    repo,
    api: o.api === undefined ? null : o.api,
    online: () => net.online,
    readImage: o.readImage ?? (async (u) => `data:image/jpeg;base64,${Buffer.from(u).toString("base64")}`),
    releaseImage: (u) => files.released.push(u),
    deleteImage: (u) => files.deleted.push(u),
    sweepFiles: (k) => files.swept.push(k),
    wipeFiles: () => files.wiped++,
    locale: "de-DE",
    now: clock.now,
  });
  return { db, device, repo, flow, net, files };
}

class FakeExtract implements ExtractApi {
  calls: { ocrText?: string; leadId: string; at: number }[] = [];
  answer: ExtractResponse = { status: "done", fields: {} };
  fail: unknown = null;
  failFor = new Map<string, unknown>();
  gate: Promise<void> | null = null;
  async extract(body: { ocrText?: string; leadId: string }) {
    this.calls.push({ ...body, at: now });
    if (this.gate) await this.gate;
    const f = this.failFor.get(body.leadId) ?? this.fail;
    if (f) throw f;
    return this.answer;
  }
}
const http = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const queued = async (db: SqliteLocalDb) =>
  ((await db.getCrudBatch(500))?.crud ?? []).map((c) => ({
    op: c.op,
    id: c.id,
    paths: crudToMutation(c)?.patches.map((p) => p.path) ?? [],
  }));

const OCR = [
  { text: "Anna Becker", h: 42 },
  { text: "Leiterin Einkauf", h: 22 },
  { text: "Kessler Antriebe GmbH", h: 26 },
  { text: "Am Messegelände 4, 30521 Hannover", h: 18 },
  { text: "anna.becker@kessler-antriebe.example", h: 18 },
];
const capture = (flow: CaptureFlow, n = 1) =>
  flow.cardCaptured({
    eventId: EVENT,
    capturedBy: "jonas",
    uri: `leadfaircard://0000000${n}-0000-4000-8000-000000000000`,
    cropped: true,
  });

// @relation(US-201, scope=range_start)
describe("badge and QR loop", () => {
  // @relation(US-201-AC3, scope=range_start)
  test("the same code held still is not stored twice within 2.5 s; after 2.5 s it is a duplicate, not a new lead", async () => {
    const { repo } = await setup();
    const qs = new QuickScan(repo, { eventId: EVENT, capturedBy: "jonas", now: clock.now });
    const code =
      "BEGIN:VCARD\nN:Becker;Anna\nFN:Anna Becker\nORG:Kessler Antriebe\nEMAIL:anna@kessler.example\nEND:VCARD";
    assert.equal((await qs.code(code, "badge"))?.kind, "captured");
    now += 1200;
    assert.equal(await qs.code(code, "badge"), null);
    now += 1200;
    assert.equal(await qs.code(code, "badge"), null, "still within 2.5 s of the last sighting");
    now += 2600;
    assert.equal((await qs.code(code, "badge"))?.kind, "duplicate");
    assert.equal((await repo.list(EVENT)).length, 1, "one lead");
  });
  // @relation(US-201-AC3, scope=range_end)

  // @relation(US-201, scope=range_start)
  test("40 distinct codes handed over without waiting (3/s burst) are all stored, none dropped", async () => {
    const { repo } = await setup();
    const qs = new QuickScan(repo, { eventId: EVENT, capturedBy: "jonas", now: clock.now });
    const outs = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        qs.code(i % 2 ? `HM27-${100000 + i}` : `MECARD:N:Lang,Ben${i};ORG:K;EMAIL:b${i}@k.example;;`, "badge"),
      ),
    );
    assert.equal(outs.filter((o) => o && (o.kind === "captured" || o.kind === "badge_queued")).length, 40);
  });
  // @relation(US-201, scope=range_end)
});
// @relation(US-201, scope=range_end)

// @relation(US-202, US-203, US-203b, scope=range_start)
describe("card capture flow", () => {
  // @relation(US-202, scope=range_start)
  test("the shutter stores a lead at once with an opaque image ref only (no base64, no file path)", async () => {
    const { repo, flow } = await setup({ online: false });
    const id = await capture(flow);
    assert.equal((await repo.get(id))!.card_image, null);
    assert.equal((await flow.meta(id))!.image_uri, "leadfaircard://00000001-0000-4000-8000-000000000000");
  });
  // @relation(US-202, scope=range_end)

  // @relation(US-203b-AC1, scope=range_start)
  test("on-device OCR stays provisional on the phone: shown with '?', never written to the synced lead", async () => {
    const { db, repo, flow } = await setup({ online: false });
    const id = await capture(flow);
    const r = await flow.ocrArrived(id, OCR);
    assert.deepEqual([r.name, r.company, r.provisional], ["Anna Becker", "Kessler Antriebe GmbH", true]);
    assert.deepEqual(contactOf((await repo.get(id))!), {}, "no provisional value in the lead");
    const paths = (await queued(db)).flatMap((q) => q.paths);
    assert.ok(!paths.some((p) => p.startsWith("contact.")), `no contact patch queued: ${paths}`);
    await repo.updateContact(id, { company: "Kessler (typed)" });
    assert.equal((await flow.display(id)).company, "Kessler (typed)", "a typed value shows over the provisional one");
  });
  // @relation(US-203b-AC1, scope=range_end)

  // @relation(US-203-AC1, scope=range_start)
  test("online: the OCR text goes to the server BEFORE the image is queued; server fields fill the lead", async () => {
    const api = new FakeExtract();
    api.answer = {
      status: "done",
      fields: { firstName: "Anna", lastName: "Becker", company: "Kessler Antriebe GmbH" },
    };
    const { db, repo, flow, files } = await setup({ api });
    const id = await capture(flow);
    await flow.ocrArrived(id, [{ text: "Anna Bccker" }, { text: "Kessler Antriebe GmbH" }]);
    assert.ok(!(await queued(db)).some((q) => q.paths.includes("cardImage")));
    await flow.step();
    assert.equal(api.calls.length, 1);
    assert.equal(contactOf((await repo.get(id))!).lastName, "Becker");
    const q = await queued(db);
    assert.ok(
      q.findIndex((x) => x.paths.includes("cardImage")) > q.findIndex((x) => x.paths.includes("contact.lastName")),
      "image after the server fields",
    );
    assert.deepEqual(
      files.released,
      ["leadfaircard://00000001-0000-4000-8000-000000000000"],
      "the image file is deleted once attached",
    );
  });
  // @relation(US-203-AC1, scope=range_end)

  test("one capture's 502 does not hold back the next capture's image; both photos are queued", async () => {
    const api = new FakeExtract();
    api.answer = { status: "done", fields: { lastName: "Becker" } };
    const { repo, flow } = await setup({ api });
    const a = await capture(flow, 1);
    const b = await capture(flow, 2);
    api.failFor.set(a, http(502));
    await flow.ocrArrived(a, OCR);
    await flow.ocrArrived(b, [{ text: "Lea Wolf" }, { text: "Wolf Logistik GmbH" }, { text: "lea@wolf.example" }]);
    for (let i = 0; i < 2; i++) await flow.step();
    assert.ok((await repo.get(a))!.card_image, "A's photo goes despite the 502");
    assert.ok((await repo.get(b))!.card_image, "B is not blocked by A");
    assert.equal((await flow.meta(a))!.server, "failed");
    assert.equal((await flow.meta(b))!.server, "applied");
  });

  test("an exhausted LLM budget (429 forever) degrades to 'read later': the photo goes, the server reads it", async () => {
    const api = new FakeExtract();
    api.fail = http(429);
    const { repo, flow } = await setup({ api });
    const id = await capture(flow);
    await flow.ocrArrived(id, OCR);
    await flow.step();
    assert.equal((await flow.meta(id))!.server, "later");
    assert.ok((await repo.get(id))!.card_image);
    assert.equal(api.calls.length, 1, "no hammering of a used-up budget");
  });

  test("a timeout/abort retries with backoff (max 3 attempts) but the photo is queued after the first attempt", async () => {
    const api = new FakeExtract();
    api.fail = Object.assign(new Error("aborted"), { name: "AbortError" });
    const { repo, flow } = await setup({ api });
    const id = await capture(flow);
    await flow.ocrArrived(id, OCR);
    await flow.step();
    assert.ok((await repo.get(id))!.card_image, "photo queued after the first failed attempt");
    assert.equal((await flow.meta(id))!.server, "pending");
    await flow.step();
    assert.equal(api.calls.length, 1, "backoff: no second try before next_try_ms");
    for (let i = 0; i < 3; i++) {
      now += 60_000;
      await flow.step();
    }
    assert.equal(api.calls.length, 3);
    assert.equal((await flow.meta(id))!.server, "failed");
    assert.deepEqual(
      ["retry", "later", "failed", "failed"],
      [
        classifyExtractError(new TypeError("x")),
        classifyExtractError(http(429)),
        classifyExtractError(http(502)),
        classifyExtractError(http(400)),
      ],
    );
  });

  // @relation(US-203b-AC2, REQ-F-036, scope=range_start)
  test("offline capture, reconnect: server values replace the provisional ones (not typed); a field the user typed becomes a suggestion", async () => {
    const api = new FakeExtract();
    const { repo, flow, net } = await setup({ online: false, api });
    const id = await capture(flow);
    await flow.ocrArrived(id, [{ text: "Anna Bccker" }, { text: "Kessler Antriebe GmbH" }]);
    await repo.updateContact(id, { jobTitle: "Einkauf (typed)" });
    await flow.step();
    assert.equal(api.calls.length, 0, "offline: nothing sent");
    now += 10 * 60_000;
    net.online = true;
    api.answer = {
      status: "done",
      fields: { firstName: "Anna", lastName: "Becker", company: "Kessler Antriebe GmbH", jobTitle: "Leiterin Einkauf" },
    };
    await flow.step();
    const c = contactOf((await repo.get(id))!);
    assert.equal(c.lastName, "Becker", "the server corrects the provisional misread");
    assert.equal(c.jobTitle, "Einkauf (typed)", "the user's own edit wins");
    assert.deepEqual(await flow.suggestions(id), [
      { field: "jobTitle", current: "Einkauf (typed)", proposed: "Leiterin Einkauf" },
    ]);
    assert.equal((await flow.display(id)).provisional, false);
    await flow.accept(id, "jobTitle");
    assert.equal(contactOf((await repo.get(id))!).jobTitle, "Leiterin Einkauf");
    // a later server answer may update values it wrote itself, never typed ones
    await flow.applyServer(id, { lastName: "Becker-Wolf" });
    assert.equal(contactOf((await repo.get(id))!).lastName, "Becker-Wolf");
  });
  // @relation(US-203b-AC2, REQ-F-036, scope=range_end)

  test("undo while the image is being read: nothing is queued after the tombstone, the pass does not crash", async () => {
    let release!: () => void;
    const reading = new Promise<void>((r) => (release = r));
    const { db, repo, flow } = await setup({
      online: false,
      readImage: async (u) => (await reading, `data:image/jpeg;base64,${u.length}`),
    });
    const id = await capture(flow);
    now += 21_000; // past the image wait
    const pass = flow.step();
    await new Promise((r) => setTimeout(r, 5));
    await flow.undo(id);
    release();
    await pass;
    const q = (await queued(db)).filter((x) => x.id === id);
    const tomb = q.findIndex((x) => x.paths.includes("deletedAt"));
    assert.ok(tomb >= 0);
    assert.ok(!q.slice(tomb).some((x) => x.paths.includes("cardImage")), "no card image after the tombstone");
    assert.equal((await repo.get(id))!.card_image, null);
  });

  test("undo while the OCR text is in flight: the late server answer is dropped, other captures still get their photos", async () => {
    const api = new FakeExtract();
    let open!: () => void;
    api.gate = new Promise<void>((r) => (open = r));
    api.answer = { status: "done", fields: { lastName: "Becker" } };
    const { repo, flow } = await setup({ api });
    const a = await capture(flow, 1);
    const b = await capture(flow, 2);
    await flow.ocrArrived(a, OCR);
    await flow.ocrArrived(b, [{ text: "Lea Wolf" }, { text: "Wolf GmbH" }]);
    const pass = flow.step();
    await new Promise((r) => setTimeout(r, 5));
    await flow.undo(a);
    open();
    await pass;
    await flow.step();
    assert.equal(contactOf((await repo.get(a))!).lastName, undefined, "no write to the undone lead");
    assert.ok((await repo.get(b))!.card_image, "B still gets its photo");
  });

  // @relation(US-212, scope=range_start)
  test("an import or capture without OCR text still gets its image after 5 s", async () => {
    const { repo, flow } = await setup({ online: false });
    const id = await capture(flow);
    await flow.step();
    assert.equal((await repo.get(id))!.card_image, null);
    now += 5_001;
    await flow.step();
    assert.equal((await flow.meta(id))!.server, "none");
    now += 20_000;
    await flow.step();
    assert.ok((await repo.get(id))!.card_image);
  });
  // @relation(US-212, scope=range_end)
});
// @relation(US-202, US-203, US-203b, scope=range_end)

describe("card files are deleted: attach, undo, erasure/retention, wipe", () => {
  test("undo deletes the image after the 10 s restore window; restore within it brings the lead back", async () => {
    const { repo, flow, files } = await setup({ online: false });
    const a = await capture(flow, 1);
    const b = await capture(flow, 2);
    await flow.undo(a);
    await flow.undo(b);
    assert.ok((await repo.get(a))!.deleted_at, "tombstoned at once");
    assert.equal(await flow.restore(b), true);
    assert.equal((await repo.get(b))!.deleted_at, null, "restored");
    now += 10_001;
    await flow.step();
    assert.deepEqual(files.deleted, ["leadfaircard://00000001-0000-4000-8000-000000000000"]);
    assert.equal(await flow.meta(a), null);
    assert.equal(await flow.restore(a), false, "too late");
  });

  test("erasure / retention: a lead the sync removed loses its capture record and files", async () => {
    const { db, flow, files } = await setup({ online: false });
    const a = await capture(flow, 1);
    const b = await capture(flow, 2);
    await db.execute("DELETE FROM leads WHERE id = ?", [a]); // what a sync REMOVE (erased / purged lead) does
    now += LEAD_GRACE_MS; // a fresh capture's lead may only be on its way back from the sync
    await flow.sweep();
    assert.equal(await flow.meta(a), null);
    assert.ok(files.deleted.includes("leadfaircard://00000001-0000-4000-8000-000000000000"));
    assert.deepEqual(
      files.swept.at(-1),
      ["leadfaircard://00000002-0000-4000-8000-000000000000"],
      "only the live capture's file is kept",
    );
    assert.ok(await flow.meta(b));
  });

  test("a sweep while a capture is being stored keeps that card's files (CI: stored=1 files=0)", async () => {
    const { repo, flow, files } = await setup({ online: false });
    const create = repo.create.bind(repo);
    let swept: Promise<void> | null = null;
    // the lead count changes with the create: the app sweeps right then, before the capture record exists
    repo.create = async (n) => {
      const id = await create(n);
      swept = flow.sweep();
      await swept;
      return id;
    };
    const uri = "leadfaircard://00000009-0000-4000-8000-000000000000";
    await flow.cardCaptured({ eventId: EVENT, capturedBy: "booth", uri, cropped: true });
    assert.ok(swept);
    assert.ok(files.swept.at(-1)!.includes(uri), "the card being stored is kept");
    await flow.sweep();
    assert.ok(files.swept.at(-1)!.includes(uri), "and kept by its capture record afterwards");
  });

  // @relation(US-203-AC2, scope=range_start)
  test("a fresh capture whose lead is briefly gone from the phone keeps its OCR text and files; the text goes to the server once the lead is back", async () => {
    const api = new FakeExtract();
    api.answer = {
      status: "done",
      fields: { firstName: "Anna", lastName: "Becker", company: "Kessler Antriebe GmbH" },
    };
    const { db, repo, flow, files } = await setup({ api });
    const id = await capture(flow, 3);
    const row = (await repo.get(id))! as unknown as Record<string, unknown>;
    // a sync checkpoint without the just-uploaded lead (CI: the phone deleted it for a moment)
    await db.execute("DELETE FROM leads WHERE id = ?", [id]);
    const r = await flow.ocrArrived(id, OCR);
    assert.equal(r.name, "Anna Becker", "the provisional name from the card");
    await flow.sweep();
    await flow.step();
    assert.ok(await flow.meta(id), "the capture record stays");
    assert.ok(
      files.swept.at(-1)!.includes("leadfaircard://00000003-0000-4000-8000-000000000000"),
      "its card files stay",
    );
    assert.equal(api.calls.length, 0, "nothing to apply the server's fields to yet");
    // the next checkpoint brings the lead back
    const cols = Object.keys(row);
    await db.execute(
      `INSERT INTO leads (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
      cols.map((c) => row[c] as never),
    );
    now += 1_500;
    await flow.step();
    assert.equal(api.calls.length, 1, "the OCR text went to the server");
    assert.equal(contactOf((await repo.get(id))!).lastName, "Becker");
  });
  // @relation(US-203-AC2, scope=range_end)

  test("sign-out / remote wipe deletes every stored card", async () => {
    const { flow, files } = await setup();
    await capture(flow);
    flow.wipe();
    assert.equal(files.wiped, 1);
  });
});

// @relation(US-204, US-214, US-201, scope=range_start)
describe("duplicates, undo, camera first, last mode", () => {
  test("the same card captured twice within 10 s (a dropout re-trigger) is undone, the first capture stays", async () => {
    const { repo, flow } = await setup({ online: false });
    const a = await capture(flow, 1);
    await flow.ocrArrived(a, OCR);
    now += 2_000;
    const b = await capture(flow, 2);
    const r = await flow.ocrArrived(
      b,
      OCR.map((l) => ({ ...l, text: l.text.replace("Einkauf", "Einkaut") })),
    );
    assert.equal(r.duplicateOf, a);
    assert.ok((await repo.get(b))!.deleted_at);
    assert.equal((await repo.get(a))!.deleted_at, null);
    // a different card at the same spot is not a duplicate
    const c = await capture(flow, 3);
    assert.equal(
      (await flow.ocrArrived(c, [{ text: "Lea Wolf" }, { text: "Wolf Logistik GmbH" }, { text: "lea@wolf.example" }]))
        .duplicateOf,
      undefined,
    );
    assert.equal(sameCardText("Anna Becker Kessler GmbH anna@k.example", "Lea Wolf Wolf GmbH lea@w.example"), false);
  });

  // @relation(US-204, scope=range_start)
  test("the stack keeps captures undoable for 60 s, newest first, with age and detail", () => {
    let t = 0;
    const s = new UndoStack(() => t);
    s.push("a", "Anna Becker", "Kessler");
    t = 20_000;
    s.push("b", "Badge ···1234");
    assert.deepEqual(
      s.list().map((r) => [r.leadId, r.ageMs]),
      [
        ["b", 0],
        ["a", 20_000],
      ],
    );
    t = 60_001;
    assert.equal(s.canUndo("a"), false);
    assert.equal(badgeLabel("HM27-104567"), "···4567");
  });
  // @relation(US-204, scope=range_end)

  // @relation(US-214-AC2, scope=range_start)
  test("returning from the pocket keeps the screen (never the camera); only a pending share goes to import; choosing an event opens the camera", () => {
    assert.equal(foregroundRoute(false), null, "the list, a half-filled lead, Settings: unchanged");
    assert.equal(foregroundRoute(true), "/import", "a share in flight goes to the import screen");
    assert.equal(shouldOpenCameraOnEvent(null, "ev1", true), true);
    assert.equal(shouldOpenCameraOnEvent("ev1", "ev1", true), false);
    assert.equal(shouldOpenCameraOnEvent(null, "ev1", false), false, "not during app start");
  });
  // @relation(US-214-AC2, scope=range_end)

  // @relation(US-214, scope=range_start)
  test("back on the camera returns to the previous screen; as the first screen (cold start) it goes to the lead list, never out of the app", () => {
    assert.deepEqual(cameraBack(true), { kind: "back" }, "opened from the list, a lead or the tab bar: back to it");
    assert.deepEqual(
      cameraBack(false),
      { kind: "replace", to: "/(tabs)" },
      "camera is the first screen (cold start): the lead list",
    );
  });
  // @relation(US-214, scope=range_end)

  // @relation(US-201, scope=range_start)
  test("the camera reopens in the last used mode (Badge/QR merged into Code)", async () => {
    const { db } = await setup();
    assert.equal(await lastMode(db), "code");
    await kvSet(db, "capture.mode", "card");
    assert.equal(await lastMode(db), "card");
    await kvSet(db, "capture.mode", "qr");
    assert.equal(await lastMode(db), "code");
  });
  // @relation(US-201, scope=range_end)

  // @relation(US-116-AC1, scope=range_start)
  test("the camera opens in the event's camera default until staff pick a mode for that event", async () => {
    const { db } = await setup();
    const CARD_EV = "0193a6c0-0000-7000-8000-0000000000e2";
    await db.execute("INSERT INTO events (id, name, camera_default) VALUES (?, 'ID only Messe', 'card')", [CARD_EV]);
    await db.execute("INSERT INTO events (id, name, camera_default) VALUES (?, 'Badge Messe', 'badge')", [EVENT]);
    await kvSet(db, "capture.mode", "batch");
    assert.equal(await startMode(db, CARD_EV), "card", "ID-only badges: card mode");
    assert.equal(await startMode(db, EVENT), "code", "readable badges: code mode");
    assert.equal(
      await startMode(db, "0193a6c0-0000-7000-8000-0000000000e3"),
      "batch",
      "no decision: the last used mode",
    );
    await kvSet(db, `capture.mode.event:${CARD_EV}`, "code");
    assert.equal(await startMode(db, CARD_EV), "code", "the event's own last choice wins");
  });
  // @relation(US-116-AC1, scope=range_end)
});
// @relation(US-204, US-214, US-201, scope=range_end)

describe("on-device OCR parser and crop geometry", () => {
  // @relation(US-203b, scope=range_start)
  test("parser on the eval set's simulated device OCR: name >= 85 %, company >= 80 %", () => {
    const n = (s?: string) =>
      (s ?? "")
        .normalize("NFD")
        .replace(/[̀-ͯ]/g, "")
        .toLowerCase()
        .replace(/g\.?m\.?b\.?h\.?/g, "gmbh")
        .replace(/[^a-z0-9]/g, "");
    let tot = 0,
      name = 0,
      comp = 0;
    for (const f of ["cards-synth-v1", "cards-synth-v1-plus"]) {
      for (const l of readFileSync(join(import.meta.dirname, "../../../eval/datasets", f, "ground-truth.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)) {
        const g = JSON.parse(l);
        if (!g.deviceOcr || g.script !== "latin" || !g.expect.legible || g.expect.multiplePeople) continue;
        tot++;
        const p = parseCardText(g.deviceOcr);
        if (n(p.firstName) === n(g.expected.firstName) && n(p.lastName) === n(g.expected.lastName)) name++;
        if (n(p.company) === n(g.expected.company)) comp++;
      }
    }
    assert.ok(tot >= 60, `cases ${tot}`);
    assert.ok(name / tot >= 0.85, `name ${name}/${tot}`);
    assert.ok(comp / tot >= 0.8, `company ${comp}/${tot}`);
  });
  // @relation(US-203b, scope=range_end)

  test("parser: bigger type wins for the name, particles stay with the last name, OCR digit confusions in names are fixed", () => {
    assert.deepEqual(
      displayLine(
        parseCardText([
          { text: "THAMES COMPONENTS", h: 50 },
          { text: "Anna van Dijk", h: 30 },
          { text: "Thames Components Ltd", h: 20 },
        ]),
      ),
      { name: "Anna van Dijk", company: "Thames Components Ltd" },
    );
    const p = parseCardText("SABINE W0LF\nLeiterin Einkauf\nSonnen Elektronik GmbH\nwolf@sonnen.example");
    assert.deepEqual(
      [p.firstName, p.lastName, p.company, p.jobTitle],
      ["Sabine", "Wolf", "Sonnen Elektronik GmbH", "Leiterin Einkauf"],
    );
  });

  test("quad IoU (same algorithm as the native core)", () => {
    const sq = [0, 0, 10, 0, 10, 10, 0, 10];
    assert.equal(quadIou(sq, sq), 1);
    assert.ok(Math.abs(quadIou(sq, [5, 0, 15, 0, 15, 10, 5, 10]) - 1 / 3) < 1e-9);
    assert.equal(quadIou(sq, [20, 20, 30, 20, 30, 30, 20, 30]), 0);
    assert.equal(quadIou(sq, [0, 10, 10, 10, 10, 0, 0, 0]), 1, "winding does not matter");
  });
});
