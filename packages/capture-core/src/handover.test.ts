// @relation(US-241, scope=file)
// Offline queue: a hand-over is queued with the other writes (after the capture it follows) and
// uploaded as one `entity: "handover"` mutation (sync contract 1.6); a note gets its own entry id; nothing invalid.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { parseHandover, type Mutation } from "@leadfair/sync-core";
import { openDevice } from "./device.ts";
import { LeadRepo } from "./repo.ts";
import { HandoverInvalid, handOver } from "./handover.ts";
import { crudToMutation } from "./upload.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";
const JONAS = "0193a6c0-0000-7000-8000-00000000a001";

// @relation(US-241-AC1, scope=range_start)
test("offline: capture, then hand over; the queue uploads both in order, the hand-over as one mutation with its note", async () => {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, {
    clock: { now: () => Date.now() },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const repo = new LeadRepo(device);
  const id = await repo.create({
    eventId: EVENT,
    source: "manual",
    capturedBy: "booth",
    contact: { lastName: "Visitor" },
  } as never);
  const hid = await handOver(device, { leadId: id, toUserId: JONAS, toLabel: "Jonas", note: "  come to booth 4 " });
  const b = await db.getCrudBatch(100);
  const ms = (b?.crud ?? []).map(crudToMutation).filter((m): m is Mutation => m !== null);
  assert.deepEqual(
    ms.map((m) => m.entity),
    ["lead", "handover"],
  );
  const h = ms[1]!;
  assert.equal(h.id, id);
  assert.equal(h.mutation_id, hid);
  const p = parseHandover(h);
  assert.ok(!("invalid" in p));
  assert.equal(!("invalid" in p) && p.note, "come to booth 4");
  assert.ok(!("invalid" in p) && p.noteId);
  assert.equal(
    (await db.getOptional<{ to_label: string }>("SELECT to_label FROM handovers WHERE id = ?", [hid]))?.to_label,
    "Jonas",
    "shown as pending until the server took it",
  );
  await assert.rejects(handOver(device, { leadId: id, toUserId: "nobody", toLabel: null }), HandoverInvalid);
});
// @relation(US-241-AC1, scope=range_end)
