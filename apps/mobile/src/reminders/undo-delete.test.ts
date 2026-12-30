// @relation(US-205, scope=file)
// Undo after a delete works for its full 5 s online too. The tombstone is written
// only when the undo window closes (or the app goes to the background), so an Undo never races the sync that
// removes the row from the phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PendingDeletes } from "./undo-delete.ts";

function fakeTimers() {
  let now = 0;
  const q: { at: number; fn: () => void; id: number }[] = [];
  let n = 0;
  return {
    set: (fn: () => void, ms: number) => (q.push({ at: now + ms, fn, id: ++n }), n),
    clear: (id: number) => void q.splice(q.findIndex((x) => x.id === id) >>> 0, q.some((x) => x.id === id) ? 1 : 0),
    advance(ms: number) {
      now += ms;
      for (const x of q.filter((y) => y.at <= now)) {
        q.splice(q.indexOf(x), 1);
        x.fn();
      }
    },
  };
}

// @relation(US-205-AC1, scope=range_start)
test("the delete is committed when the 5 s undo window closes, not before", async () => {
  const t = fakeTimers();
  const done: string[] = [];
  const p = new PendingDeletes(async (id) => void done.push(id), 5000, t);
  p.delete("a");
  assert.ok(p.has("a"), "hidden from the list at once");
  t.advance(4999);
  assert.deepEqual(done, []);
  t.advance(1);
  assert.deepEqual(done, ["a"]);
  assert.equal(p.has("a"), false);
});
// @relation(US-205-AC1, scope=range_end)

// @relation(US-205-AC1, scope=range_start)
test("Undo within the window: nothing is written, the lead is back", () => {
  const t = fakeTimers();
  const done: string[] = [];
  const p = new PendingDeletes(async (id) => void done.push(id), 5000, t);
  p.delete("a");
  t.advance(4000);
  assert.equal(p.undo("a"), true);
  t.advance(5000);
  assert.deepEqual(done, []);
  assert.equal(p.has("a"), false);
  assert.equal(p.undo("a"), false, "too late / unknown");
});
// @relation(US-205-AC1, scope=range_end)

test("the app going to the background commits pending deletes at once (a kill never resurrects them silently)", () => {
  const t = fakeTimers();
  const done: string[] = [];
  const p = new PendingDeletes(async (id) => void done.push(id), 5000, t);
  p.delete("a");
  p.delete("b");
  p.flush();
  assert.deepEqual(done.sort(), ["a", "b"]);
  t.advance(6000);
  assert.equal(done.length, 2);
});
