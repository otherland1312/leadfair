// @relation(US-247, scope=file)
// Offline queue: a help request and "On my way" are queued with the other writes and uploaded as
// `help_request` / `help_answer` mutations; "On my way" shows at once on the phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { Mutation } from "@leadfair/sync-core";
import { openDevice } from "./device.ts";
import { answerHelp, askForHelp } from "./help.ts";
import { crudToMutation } from "./upload.ts";
import { SqliteLocalDb } from "./testing/sqlite.ts";

const EVENT = "0193a6c0-0000-7000-8000-0000000000e1";

// @relation(US-247-AC2, scope=range_start)
test("offline: a help request shows at once and is queued; 'On my way' to a colleague's request is queued as help_answer", async () => {
  const db = new SqliteLocalDb();
  const device = await openDevice(db, {
    clock: { now: () => Date.now() },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const id = await askForHelp(device, {
    eventId: EVENT,
    topic: " Hydraulics ",
    targets: null,
    me: { userId: "u-me", label: "Me" },
  });
  const row = await db.getOptional<{ topic: string; requester_user_id: string }>(
    "SELECT topic, requester_user_id FROM help_requests WHERE id = ?",
    [id],
  );
  assert.deepEqual({ ...row }, { topic: "Hydraulics", requester_user_id: "u-me" });
  await db.execute(
    "INSERT INTO help_requests (id, event_id, requester_user_id, requester_label, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
    [
      "0193a6c0-0000-7000-8000-00000000beef",
      EVENT,
      "u-jonas",
      "Jonas",
      new Date().toISOString(),
      new Date(Date.now() + 900_000).toISOString(),
    ],
  );
  await answerHelp(device, "0193a6c0-0000-7000-8000-00000000beef", { userId: "u-me", label: "Me" });
  const ans = await db.getOptional<{ answered_by_user_id: string }>(
    "SELECT answered_by_user_id FROM help_requests WHERE id = ?",
    ["0193a6c0-0000-7000-8000-00000000beef"],
  );
  assert.equal(ans?.answered_by_user_id, "u-me");
  const b = await db.getCrudBatch(100);
  const ms = (b?.crud ?? []).map(crudToMutation).filter((m): m is Mutation => m !== null);
  assert.deepEqual(
    ms.map((m) => m.entity),
    ["help_request", "help_answer"],
  );
  assert.equal(ms[1]!.id, "0193a6c0-0000-7000-8000-00000000beef");
});
// @relation(US-247-AC2, scope=range_end)
