// @relation(REQ-F-037, REQ-NF-001, REQ-NF-047, REQ-F-039, scope=file)
// Device-side edge cases of the upload queue, against the shared batch core through
// MemoryServer.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { openDevice } from "./device.ts";
import { LeadRepo } from "./repo.ts";
import { DeviceWiped, HttpError, Uploader } from "./upload.ts";
import { parkedLeads, retryParked } from "./parked.ts";
import { leadStatus } from "./status.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";
import { MemoryServer } from "./testing/memory-server.ts";
import type { MutationBatch } from "@leadfair/sync-core";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const rnd = (n: number) => new Uint8Array(randomBytes(n));

async function phone(clock = { now: () => Date.now() }) {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, { clock, random: rnd });
  return { db, device, repo: new LeadRepo(device) };
}

// @relation(REQ-F-037, scope=range_start)
describe("patches the server drops are surfaced", () => {
  test("notes over the limit: the drop lands in sync_issues and the lead shows Fix", async () => {
    const { db, device, repo } = await phone();
    const server = new MemoryServer({ clock: { now: () => Date.now() } });
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x", contact: { lastName: "N" } });
    await repo.setNotes(id, "x".repeat(5001));
    await new Uploader(device, server.api()).drain();
    const issues = (await db.getAll<{ lead_id: string; code: string }>("SELECT lead_id, code FROM sync_issues")).map(
      (r) => ({ ...r }),
    );
    assert.deepEqual(issues, [{ lead_id: id, code: "dropped:invalid_value" }]);
    db.applyCheckpoint("leads", server.checkpoint());
    assert.equal(
      leadStatus((await repo.get(id))!, { pending: new Set(), uploading: new Set(), issues: new Set([id]) }),
      "error",
    );
  });
});
// @relation(REQ-F-037, scope=range_end)

// @relation(REQ-NF-001, scope=range_start)
describe("an app kill between recording issues and completing never locks the queue", () => {
  test("the next try rewrites the same issue rows and completes", async () => {
    const { db, device, repo } = await phone();
    await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    const api = {
      postMutations: async (b: MutationBatch) => ({
        applied: [],
        rejected: b.mutations.map((m) => ({
          mutation_id: m.mutation_id,
          id: m.id,
          code: "forbidden" as const,
          reason: "scope",
          retryable: false,
        })),
        server_time: Date.now(),
        hlc: "000000000000001.000000.server",
      }),
    };
    const orig = db.getCrudBatch.bind(db);
    let killed = false;
    db.getCrudBatch = async (n?: number) => {
      const b = await orig(n);
      if (b && !killed) {
        killed = true;
        return {
          ...b,
          complete: async () => {
            throw new Error("app killed");
          },
        };
      }
      return b;
    };
    const up = new Uploader(device, api);
    await assert.rejects(up.uploadOnce());
    await up.uploadOnce();
    assert.equal(db.queueLength(), 0);
    assert.equal((await db.getAll("SELECT * FROM sync_issues")).length, 1);
  });
});
// @relation(REQ-NF-001, scope=range_end)

// @relation(REQ-F-037, scope=range_start)
describe("a refused lead stays visible and can be retried", () => {
  test("after download the refused create is listed as parked; retry uploads it once the scope is fixed", async () => {
    const { db, device, repo } = await phone();
    const server = new MemoryServer({ clock: { now: () => Date.now() } });
    let allowed = false;
    server.authorize = () =>
      allowed ? null : { code: "forbidden", reason: "event outside your scope", retryable: false };
    const id = await repo.create({
      eventId: EVENT,
      source: "manual",
      capturedBy: "x",
      contact: { lastName: "Parked" },
    });
    await repo.setAnswer(id, "interest", ["A"]);
    const up = new Uploader(device, server.api());
    await up.drain();
    db.applyCheckpoint("leads", server.checkpoint());
    assert.equal(await repo.get(id), null, "the local row is gone after the download");
    const parked = await parkedLeads(repo, EVENT);
    assert.deepEqual(
      parked.map((p) => [p.leadId, p.code, p.row.last_name]),
      [[id, "forbidden", "Parked"]],
    );
    allowed = true;
    assert.ok(await retryParked(repo, id));
    await up.drain();
    assert.equal(server.records.get(id)?.lead.contact.lastName, "Parked");
    assert.deepEqual(server.records.get(id)?.lead.answers, { interest: ["A"] });
    assert.equal((await parkedLeads(repo)).length, 0);
  });
});
// @relation(REQ-F-037, scope=range_end)

// @relation(REQ-NF-047, scope=range_start)
describe("skewed device clocks", () => {
  test("device clock +30 min, create + edits offline: everything arrives after one re-stamp", async () => {
    const now = Date.now();
    const { device, repo } = await phone({ now: () => now + 30 * 60_000 });
    const server = new MemoryServer({ clock: { now: () => now } });
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x", contact: { lastName: "Skew" } });
    await repo.setNotes(id, "important note");
    await repo.updateContact(id, { company: "Skew AG" });
    await new Uploader(device, server.api()).drain();
    const lead = server.records.get(id)!.lead;
    assert.deepEqual([lead.notes, lead.contact.company], ["important note", "Skew AG"]);
  });

  test("after a clock jump the device's newer edit still beats its own older one", async () => {
    let now = Date.parse("2026-11-27T10:00:00Z");
    let jump = 0;
    const server = new MemoryServer({ clock: { now: () => now } });
    const { device, repo } = await phone({ now: () => now + jump });
    const up = new Uploader(device, server.api());
    const id = await repo.create({ eventId: EVENT, source: "manual", capturedBy: "d" });
    await up.drain();
    now += 1000;
    jump = 4 * 60_000; // accepted (inside the budget)
    await repo.setNotes(id, "v1 older");
    await up.drain();
    now += 60_000;
    jump = 30 * 60_000; // refused, re-stamped
    await repo.setNotes(id, "v2 newer");
    await up.drain();
    assert.equal(server.records.get(id)!.lead.notes, "v2 newer");
  });
});
// @relation(REQ-NF-047, scope=range_end)

// @relation(REQ-F-039, scope=range_start)
describe("a wiped device", () => {
  test("410 from the server is DeviceWiped (the app clears its store), not a queue full of issues", async () => {
    const { db, device, repo } = await phone();
    await repo.create({ eventId: EVENT, source: "manual", capturedBy: "x" });
    const up = new Uploader(device, {
      postMutations: async () => {
        throw new HttpError(410, "wiped");
      },
    });
    await assert.rejects(up.uploadOnce(), DeviceWiped);
    assert.equal((await db.getAll("SELECT * FROM sync_issues")).length, 0);
  });
});
// @relation(REQ-F-039, scope=range_end)
