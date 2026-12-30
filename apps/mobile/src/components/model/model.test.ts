// Unit tests of the platform-free component models (Toast v2 timing, sync vocabulary mapping, note runs,
// rating/type wording). The React Native views render these models; their visuals are covered by the
// component gallery (src/components/gallery, screenshots by `pnpm design:gallery`, tools/design) and the token lint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tokens } from "@leadfair/design-tokens";
import { syncLabel, syncStateOf } from "./sync.ts";
import { extendDeadline, toastDuration } from "./toast.ts";
import { initials, noteRuns, type NoteEntry } from "./notes.ts";
import { nextRating, ratingA11y, typeChipModel } from "./rating.ts";

test("SyncStatus: app states map onto one vocabulary; the booth never sees CRM errors", () => {
  assert.equal(syncStateOf("local"), "local");
  assert.equal(syncStateOf("queued"), "local");
  assert.equal(syncStateOf("syncing"), "local", "on the phone until the server confirms");
  assert.equal(syncStateOf("synced"), "sent");
  assert.equal(syncStateOf("synced", { crmPaused: true }), "paused");
  assert.equal(syncStateOf("crm"), "crm");
  assert.equal(syncStateOf("error"), "needs");
  assert.equal(
    syncStateOf("error", { crmError: true }),
    "paused",
    "a CRM error reads as the calm 'CRM paused' on the booth",
  );
  assert.equal(syncStateOf("local", { missing: 2 }), "needs");
  assert.equal(syncLabel("needs", "en", 2), "Needs 2 answers");
  assert.equal(syncLabel("needs", "en", 1), "Needs 1 answer");
  assert.equal(syncLabel("needs", "de", 2), "2 Antworten fehlen");
  assert.equal(syncLabel("local", "de"), "Auf dem Telefon");
});

test("Toast v2: capture with undo stays the undo window, rating tap extends, warning/error stay", () => {
  assert.equal(toastDuration("capture", true, tokens), tokens.motion.duration.undoWindow);
  assert.equal(tokens.motion.duration.undoWindow, 5000, "XG-TR-2 undo 5 s");
  assert.equal(toastDuration("success", false, tokens), tokens.motion.duration.toast);
  assert.equal(toastDuration("error", false, tokens), null);
  assert.equal(toastDuration("warning", true, tokens), null);
  assert.equal(extendDeadline(10_000, 8_000, tokens), 12_000);
  assert.equal(extendDeadline(10_000, 11_000, tokens), 13_000, "never extends from the past");
});

test("NoteLog: time order by HLC, ties by author, deleted gone, runs by author with time gap", () => {
  const e = (id: string, authorId: string, at: string, extra: Partial<NoteEntry> = {}): NoteEntry => ({
    id,
    authorId,
    authorName: authorId === "me" ? "Nora Lindqvist" : "Jonas Weber",
    body: id,
    at,
    ...extra,
  });
  const runs = noteRuns(
    [
      e("3", "jonas", "2027-04-19T10:02:00Z"),
      e("1", "me", "2027-04-19T10:00:00Z"),
      e("2", "me", "2027-04-19T10:01:00Z"),
      e("x", "me", "2027-04-19T10:01:30Z", { deletedAt: "2027-04-19T10:05:00Z" }),
      e("4", "jonas", "2027-04-19T10:20:00Z"),
      e("5b", "zed", "2027-04-19T10:30:00Z"),
      e("5a", "anna", "2027-04-19T10:30:00Z"),
    ],
    "me",
  );
  assert.deepEqual(
    runs.map((r) => r.entry.id),
    ["1", "2", "3", "4", "5a", "5b"],
  );
  assert.deepEqual(
    runs.map((r) => r.own),
    [true, true, false, false, false, false],
  );
  assert.deepEqual(
    runs.map((r) => r.firstOfRun),
    [true, false, true, true, true, true],
    "jonas 10:02 and 10:20 are separate runs (gap > 5 min)",
  );
  assert.deepEqual(
    runs.map((r) => r.lastOfRun),
    [false, true, true, true, true, true],
  );
  assert.equal(initials("Jonas Weber"), "JW");
  assert.equal(initials("Anna-Lena Müller-Lüdenscheidt"), "AM");
  assert.equal(initials(""), "?");
});

test("RatingSegment / TypeChip wording: neutral letters, word only in the label", () => {
  assert.equal(ratingA11y("A", true, "en"), "Rating A", "selection comes from accessibilityState, not the label");
  assert.equal(ratingA11y("B", false, "de"), "Bewertung B");
  assert.equal(nextRating("A", "A"), "A");
  assert.equal(nextRating(null, "C"), "C");
  const m = typeChipModel("customer", "de");
  assert.ok(!("letter" in m), "no letter on the chip");
  assert.equal(m.a11y, "Kontaktart: Kunde. Ändern");
  assert.equal(typeChipModel("competitor", "en").sales, false);
});

test("NoteLog: concurrent offline entries order by HLC, not by device wall clock", () => {
  const runs = noteRuns(
    [
      {
        id: "b",
        authorId: "jonas",
        authorName: "Jonas Weber",
        body: "b",
        at: "2027-04-19T10:00:00Z",
        hlc: "2027-04-19T10:05:00.000Z-0001-dev2",
      },
      {
        id: "a",
        authorId: "me",
        authorName: "Me",
        body: "a",
        at: "2027-04-19T10:09:00Z",
        hlc: "2027-04-19T10:04:00.000Z-0000-dev1",
      },
    ],
    "me",
  );
  assert.deepEqual(
    runs.map((r) => r.entry.id),
    ["a", "b"],
  );
});

test("Toast hold: an open sheet keeps the toast alive and bound to its lead; the next scan queues", async () => {
  const { toastReducer, emptyQueue } = await import("./toast.ts");
  const e = (id: string) => ({ id, kind: "capture" as const, hasUndo: true, payload: { lead: id } });
  let s = toastReducer(emptyQueue<{ lead: string }>(), { type: "show", entry: e("lead-1"), now: 0 }, tokens);
  assert.equal(s.deadline, 5000);
  s = toastReducer(s, { type: "hold" }, tokens); // type sheet opens at 4 s
  s = toastReducer(s, { type: "tick", now: 6000 }, tokens);
  assert.equal(s.current?.id, "lead-1", "scenario A: the toast (and the sheet in it) does not vanish under the thumb");
  s = toastReducer(s, { type: "show", entry: e("lead-2"), now: 6500 }, tokens); // next badge scanned
  assert.equal(s.current?.id, "lead-1", "scenario B: slots stay bound to lead-1, never retargeted");
  assert.equal(s.next?.id, "lead-2");
  s = toastReducer(s, { type: "release", now: 7000 }, tokens);
  assert.equal(s.current?.id, "lead-2", "after the pick the queued toast shows");
  assert.equal(s.deadline, 12000);
});

test("Toast timer: an update with the same id keeps (never shortens) the deadline; screen reader = sticky", async () => {
  const { toastReducer, emptyQueue } = await import("./toast.ts");
  const e = (id: string, name: string) => ({ id, kind: "capture" as const, hasUndo: true, payload: { name } });
  let s = toastReducer(emptyQueue<{ name: string }>(), { type: "show", entry: e("l1", "Anna?"), now: 0 }, tokens);
  s = toastReducer(s, { type: "extend", now: 4000 }, tokens); // rating tap -> 7 s
  s = toastReducer(s, { type: "show", entry: e("l1", "Anna Becker"), now: 4500 }, tokens); // confirmed name arrives
  assert.equal(s.deadline, 7000);
  assert.equal((s.current?.payload as { name: string }).name, "Anna Becker");
  const sr = toastReducer(emptyQueue(), { type: "show", entry: e("l2", "x"), now: 0, screenReader: true }, tokens);
  assert.equal(sr.deadline, null);
  assert.equal(toastReducer(s, { type: "tick", now: 7000 }, tokens).current, null);
});

test("a 'needs' pill keeps the sync state underneath for its icon", async () => {
  const { underlyingState } = await import("./sync.ts");
  assert.equal(underlyingState("local"), "local");
  assert.equal(underlyingState("synced"), "sent");
  assert.equal(underlyingState("error"), "sent");
});

test("note order never mixes HLC and wall time", () => {
  const runs = noteRuns(
    [
      {
        id: "noon-hlc",
        authorId: "a",
        authorName: "A",
        body: "",
        at: "2027-04-19T12:00:00Z",
        hlc: "2027-04-19T12:00:00.000Z-0000-d1",
      },
      { id: "nine", authorId: "b", authorName: "B", body: "", at: "2027-04-19T09:00:00Z" },
    ],
    "a",
  );
  assert.deepEqual(
    runs.map((r) => r.entry.id),
    ["nine", "noon-hlc"],
  );
});

// @relation(US-204, scope=range_start)
test("D24 a capture toast (name, type row, Undo; no rating) keeps its lines from the first frame (nothing moves under the thumb)", async () => {
  const { toastLines } = await import("./toast.ts");
  const first = toastLines({ kind: "capture" }, { row: true, hint: false, reserveHint: false });
  const lookup = toastLines({ kind: "capture" }, { row: true, hint: false, reserveHint: true });
  const named = toastLines(
    { kind: "capture", name: { text: "Anna Becker" }, sub: "Kessler AG" },
    { row: true, hint: true, reserveHint: true },
  );
  assert.deepEqual(first, ["title", "name", "sub", "row", "hint"]);
  assert.deepEqual(lookup, first);
  assert.deepEqual(named, first);
  // other toasts stay compact
  assert.deepEqual(toastLines({ kind: "info" }, { row: false, hint: false, reserveHint: false }), ["title"]);
});
// @relation(US-204, scope=range_end)

// @relation(US-218-AC1, US-219-AC3, US-204, scope=range_start)
test("D27 the camera's capture toast (name, Undo, colleague label; no type, no rating) keeps one height from the first frame", async () => {
  const { toastLines } = await import("./toast.ts");
  const first = toastLines({ kind: "capture" }, { row: false, hint: false, reserveHint: false, fixed: true });
  const lookup = toastLines({ kind: "capture" }, { row: false, hint: false, reserveHint: true, fixed: true });
  const named = toastLines(
    { kind: "capture", name: { text: "Anna Becker" }, sub: "Kessler AG" },
    { row: false, hint: true, reserveHint: true, fixed: true },
  );
  assert.deepEqual(first, ["title", "name", "sub", "hint"], "no slot row: neither type nor rating on the toast");
  assert.deepEqual(lookup, first);
  assert.deepEqual(named, first);
  // a list's "Lead deleted · Undo" (capture kind, not fixed) stays compact
  assert.deepEqual(toastLines({ kind: "capture" }, { row: false, hint: false, reserveHint: false }), ["title"]);
});
// @relation(US-218-AC1, US-219-AC3, US-204, scope=range_end)

// @relation(US-219-AC2, scope=range_start)
test("D27 the list row's rating is a quiet badge: the level's short label when rated, nothing when unrated", async () => {
  const { ratingBadgeModel } = await import("./rating.ts");
  // default scale (D29): Hot / Warm / Cold; a legacy B maps by position onto the second level
  assert.deepEqual(ratingBadgeModel("B"), { key: "warm", short: "Warm", label: "Warm", index: 1, captionKey: null });
  assert.deepEqual(ratingBadgeModel("cold", undefined, "de"), {
    key: "cold",
    short: "Kalt",
    label: "Kalt",
    index: 2,
    captionKey: null,
  });
  assert.equal(ratingBadgeModel(null), null, "unrated: no badge");
  assert.equal(ratingBadgeModel(""), null);
  assert.equal(ratingBadgeModel("bogus"), null, "an unknown value never draws a badge");
});
// @relation(US-219-AC2, scope=range_end)

// @relation(US-219-AC7, US-219-AC8, scope=range_start)
test("D29 the event's scale drives segment, badge and picker; off = no badge", async () => {
  const { ratingBadgeModel, ratingSegmentModel } = await import("./rating.ts");
  const { ratingConfigOf } = await import("@leadfair/design-tokens/vocab");
  const custom = ratingConfigOf({
    enabled: true,
    scale: "custom",
    levels: [
      { key: "now", label_de: "Sofort anrufen", label_en: "Call now", crm_value: "Hot", tone: "strong" },
      { key: "later", label_de: "Später", label_en: "Later", crm_value: "Warm", tone: "normal" },
    ],
  });
  assert.deepEqual(
    ratingSegmentModel(custom, "later", "en").map((x) => [x.key, x.label, x.selected]),
    [
      ["now", "Call now", false],
      ["later", "Later", true],
    ],
  );
  assert.deepEqual(
    ratingBadgeModel("now", custom, "de"),
    { key: "now", short: "S", label: "Sofort anrufen", index: 0, captionKey: null },
    "a long label shows its initial",
  );
  assert.equal(ratingBadgeModel("C", custom)?.key, "later", "a legacy C clamps to the last level");
  const abc = ratingConfigOf({ enabled: true, scale: "abc" });
  assert.equal(
    ratingBadgeModel("A", abc)?.captionKey,
    "ds.rating.caption.A",
    "the letter scale keeps its neutral captions (D24)",
  );
  const off = ratingConfigOf({ enabled: false, scale: "hot_warm_cold" });
  assert.equal(ratingBadgeModel("hot", off), null, "rating switched off: no badge");
  assert.equal(ratingConfigOf(null).scale, "hot_warm_cold", "not synced yet: the default scale");
});
// @relation(US-219-AC7, US-219-AC8, scope=range_end)
