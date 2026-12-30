// D30 notification trigger logic (inbox.ts): only hand-overs to me, never my own change, no duplicates on re-sync,
// one summary for a bulk hand-over, the "Handed to you" entry until opened, no replay on a fresh install.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inboxOf, keyOf, noticesOf, noticeText, parseState, remember, type HandedRow } from "./inbox.ts";

const me = { userId: "u-me" };
const T0 = Date.parse("2026-11-30T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const row = (o: Partial<HandedRow> & { id: string }): HandedRow => ({
  person_name: "Vera Visitor",
  company: "Visit AG",
  owner_user_id: "u-me",
  handed_by_user_id: "u-anna",
  handed_by_label: "Anna",
  handed_at: iso(T0 + 60_000),
  handover_note_id: null,
  ...o,
});
const fresh = () => parseState(null, T0);

// @relation(US-241-AC2, scope=range_start)
test("D30 a hand-over to me by a colleague is notified once; my own hand-overs and other owners never", () => {
  const rows = [
    row({ id: "a" }),
    row({ id: "b", owner_user_id: "u-jonas" }),
    row({ id: "c", handed_by_user_id: "u-me" }),
    row({ id: "d", handed_at: null }),
  ];
  const n = noticesOf(rows, me, fresh());
  assert.deepEqual(
    n.map((x) => x.kind === "single" && x.row.id),
    ["a"],
  );
  assert.deepEqual(noticesOf(rows, { userId: null }, fresh()), [], "unknown login: nothing");
});
// @relation(US-241-AC2, scope=range_end)

// @relation(US-241-AC2, scope=range_start)
test("D30 no duplicates on re-sync: a remembered hand-over is not notified again; a new hand-over of the same conversation is", () => {
  const s1 = remember(fresh(), { notified: noticesOf([row({ id: "a" })], me, fresh()).flatMap((x) => x.keys) }, T0);
  assert.deepEqual(noticesOf([row({ id: "a" })], me, s1), [], "same rows again (re-sync, re-render, app restart)");
  assert.deepEqual(
    noticesOf([row({ id: "a" }), row({ id: "a2" })], me, s1).map((x) => x.keys),
    [[keyOf(row({ id: "a2" }))]],
  );
  const again = row({ id: "a", handed_at: iso(T0 + 120_000) });
  assert.equal(noticesOf([again], me, s1).length, 1, "handed back and handed to me again later: a new hand-over");
  // the state survives a round trip through local_kv
  assert.deepEqual(parseState(JSON.stringify(s1), T0 + 999), s1);
});
// @relation(US-241-AC2, scope=range_end)

test("D30 a fresh install does not replay older hand-overs (baseline), but the in-app entry looks back 12 h", () => {
  const s = parseState(null, T0 + 3_600_000);
  const old = row({ id: "old" });
  assert.deepEqual(noticesOf([old], me, s), []);
  assert.deepEqual(
    inboxOf([old], me, s).map((r) => r.id),
    ["old"],
  );
  assert.deepEqual(inboxOf([row({ id: "older", handed_at: iso(T0 - 13 * 3_600_000) })], me, s), []);
});

// @relation(US-417-AC2, scope=range_start)
test("D30 a bulk hand-over (one person, one hand-over time) is ONE summary notification, not one per conversation", () => {
  const rows = Array.from({ length: 200 }, (_, i) =>
    row({ id: `bulk${i}`, handed_by_user_id: "u-mgr", handed_by_label: "Lena Manager" }),
  );
  const n = noticesOf([...rows, row({ id: "solo", handed_at: iso(T0 + 5_000) })], me, fresh());
  assert.equal(n.length, 2);
  const sum = n.find((x) => x.kind === "summary")!;
  assert.equal(sum.kind === "summary" && sum.count, 200);
  const tr = (k: string, p?: Record<string, string | number>) => `${k}:${JSON.stringify(p ?? {})}`;
  assert.equal(
    noticeText(sum, { note: () => null, tr }).title,
    'handover.notify.summary:{"name":"Lena Manager","n":200}',
  );
  assert.equal(
    noticeText(sum, { note: () => null, tr }).body,
    "Visit AG",
    "companies on the lock screen, never visitor names",
  );
});
// @relation(US-417-AC2, scope=range_end)

// @relation(US-241-AC2, scope=range_start)
test("D30 text: title 'X handed you a conversation', body name · company · note; tap opens the conversation", () => {
  const n = noticesOf([row({ id: "a", handover_note_id: "n1" })], me, fresh())[0]!;
  const t = noticeText(n, {
    note: (id) => (id === "n1" ? "Hydraulics, booth 4" : null),
    tr: (k, p) => (k === "handover.notify.title" ? `${p!.name} handed you a conversation` : k),
  });
  assert.deepEqual(t, {
    title: "Anna handed you a conversation",
    body: "Vera Visitor · Visit AG · Hydraulics, booth 4",
    url: "/conversation/a",
  });
});
// @relation(US-241-AC2, scope=range_end)

test("D30 'Handed to you' stays until opened; old keys are pruned after 14 days", () => {
  const rows = [row({ id: "a" }), row({ id: "b", handed_at: iso(T0 + 90_000) })];
  assert.deepEqual(
    inboxOf(rows, me, fresh()).map((r) => r.id),
    ["b", "a"],
    "newest first",
  );
  const s = remember(fresh(), { opened: [keyOf(rows[0]!)] }, T0);
  assert.deepEqual(
    inboxOf(rows, me, s).map((r) => r.id),
    ["b"],
  );
  assert.deepEqual(remember(s, {}, T0 + 15 * 86_400_000).opened, []);
});

test("D30 synced timestamps with a space ('2026-11-30 17:16:48.938Z') parse like ISO; e-mail labels read as names", async () => {
  const { prettyName, ts } = await import("./inbox.ts");
  assert.equal(ts("2026-11-30 17:16:48.938Z"), Date.parse("2026-11-30T17:16:48.938Z"));
  assert.ok(Number.isNaN(ts(null)));
  assert.equal(prettyName("jonas.weber@demo.test"), "Jonas Weber");
  assert.equal(prettyName("Lena Manager"), "Lena Manager");
});
