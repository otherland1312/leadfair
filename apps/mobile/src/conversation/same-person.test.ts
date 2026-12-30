// @relation(US-209-AC2, scope=file)
// Phone side: which card scans the list offers as "Same person as …? Link". Pure model;
// the int test (tests/conversation/same-person-suggestion.int.test.ts) proves the server link reaches the phone.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  knownKey,
  returnDecision,
  samePersonKey,
  samePersonSuggestions,
  type ConversationRef,
  type SamePersonRow,
} from "./model.ts";

const EV = "0190a0a0-0000-7000-8000-00000000e001";
const row = (id: string, o: Partial<SamePersonRow>): SamePersonRow => ({
  id,
  event_id: EV,
  source: "manual",
  person_id: "p-anna",
  captured_at: "2027-04-19T10:00:00.000Z",
  captured_by: "jonas",
  deleted_at: null,
  first_name: null,
  last_name: null,
  ...o,
});
const mine = (r: SamePersonRow) => r.captured_by === "jonas";

// @relation(US-209-AC2, scope=range_start)
test("unit: a card scan the server linked to my earlier conversation is suggested with that visitor's name", () => {
  const rows = [
    row("a", { first_name: "Anna", last_name: "Becker" }),
    row("card", { source: "card", captured_at: "2027-04-21T09:00:00.000Z" }),
  ];
  assert.deepEqual(samePersonSuggestions(rows, { eventId: EV, mine, decided: new Set() }), [
    { leadId: "card", otherId: "a", name: "Anna Becker" },
  ]);
  assert.equal(samePersonKey("card"), "samep:card");
});
// @relation(US-209-AC2, scope=range_end)

// @relation(US-209-AC2, scope=range_start)
test("unit: never for a decided card, a colleague's conversation, another event, another person, a deleted row, a non-card or within the same-capture window", () => {
  const card = row("card", { source: "card", captured_at: "2027-04-21T09:00:00.000Z" });
  const none = (rows: SamePersonRow[], decided = new Set<string>()) =>
    assert.deepEqual(samePersonSuggestions(rows, { eventId: EV, mine, decided }), []);
  none([row("a", {}), card], new Set(["card"]));
  none([row("a", { captured_by: "lisa" }), card]);
  none([row("a", { event_id: "other" }), card]);
  none([row("a", { person_id: "p-other" }), card]);
  none([row("a", { deleted_at: "2027-04-20T00:00:00.000Z" }), card]);
  none([row("a", {}), row("typed", { source: "manual", captured_at: "2027-04-21T09:00:00.000Z" })]);
  none([row("a", { captured_at: "2027-04-21T08:59:00.000Z" }), card]);
  none([row("a", { person_id: null }), { ...card, person_id: null }]);
});
// @relation(US-209-AC2, scope=range_end)

// @relation(US-209-AC2, scope=range_start)
test("unit: the latest earlier conversation is the one offered; newest cards first", () => {
  const rows = [
    row("old", { captured_at: "2027-04-19T10:00:00.000Z", first_name: "Anna" }),
    row("newer", { captured_at: "2027-04-20T10:00:00.000Z", first_name: "Anna", last_name: "B." }),
    row("card1", { source: "card", captured_at: "2027-04-21T09:00:00.000Z" }),
    row("card2", { source: "card", captured_at: "2027-04-21T11:00:00.000Z", person_id: "p-x" }),
    row("x", { person_id: "p-x", captured_at: "2027-04-19T08:00:00.000Z" }),
  ];
  assert.deepEqual(
    samePersonSuggestions(rows, { eventId: EV, mine, decided: new Set() }).map((s) => [s.leadId, s.otherId, s.name]),
    [
      ["card2", "x", null],
      ["card1", "newer", "Anna B."],
    ],
  );
});
// @relation(US-209-AC2, scope=range_end)

// ---------------------------------------------------------------- desk mode

// @relation(US-212, US-209, scope=range_start)
test("unit: desk mode opens no return-visit picker; my earlier conversation makes the capture 'known' (booth mode keeps the picker)", () => {
  const ref = (id: string, o: Partial<ConversationRef> = {}): ConversationRef => ({
    id,
    ownerUserId: null,
    ownerLabel: "jonas",
    capturedAt: "2027-04-19T10:00:00.000Z",
    intention: null,
    mine: true,
    personName: "Anna Becker",
    onPhone: true,
    ...o,
  });
  const now = Date.parse("2027-04-21T09:00:00.000Z");
  const convs = [ref("a"), ref("fresh", { capturedAt: "2027-04-21T09:00:00.000Z" })];
  assert.equal(returnDecision(convs, { freshId: "fresh", nowMs: now }).kind, "picker");
  const desk = returnDecision(convs, { freshId: "fresh", nowMs: now, desk: true });
  assert.equal(desk.kind, "known");
  assert.equal(desk.kind === "known" && desk.latestMine.id, "a");
  // unchanged in desk mode: the same capture stays silent, a colleague's conversation is no "known" match here
  assert.equal(
    returnDecision([ref("a", { capturedAt: "2027-04-21T08:59:30.000Z" })], { freshId: "fresh", nowMs: now, desk: true })
      .kind,
    "same_capture",
  );
  assert.equal(returnDecision([ref("b", { mine: false })], { freshId: "fresh", nowMs: now, desk: true }).kind, "none");
  assert.equal(knownKey("fresh"), "known:fresh");
});
// @relation(US-212, US-209, scope=range_end)

// @relation(US-212, US-209, scope=range_start)
test("unit: the list offers a desk match ('Same person as …? Link') before any sync, once, never when decided, deleted or not captured by me", () => {
  const a = row("a", { first_name: "Anna", last_name: "Becker", person_id: null });
  const desk = row("desk", { source: "card", captured_at: "2027-04-21T09:00:00.000Z", person_id: null });
  const known = new Map([["desk", "a"]]);
  assert.deepEqual(samePersonSuggestions([a, desk], { eventId: EV, mine, decided: new Set(), known }), [
    { leadId: "desk", otherId: "a", name: "Anna Becker" },
  ]);
  // the server link of the same card later gives no second suggestion
  assert.equal(
    samePersonSuggestions(
      [
        { ...a, person_id: "p" },
        { ...desk, person_id: "p" },
      ],
      { eventId: EV, mine, decided: new Set(), known },
    ).length,
    1,
  );
  const none = (rows: SamePersonRow[], decided = new Set<string>()) =>
    assert.deepEqual(samePersonSuggestions(rows, { eventId: EV, mine, decided, known }), []);
  none([a, desk], new Set(["desk"]));
  none([a, { ...desk, deleted_at: "2027-04-21T10:00:00.000Z" }]);
  none([{ ...a, deleted_at: "2027-04-21T10:00:00.000Z" }, desk]);
  none([a, { ...desk, captured_by: "lisa" }]);
  none([a]);
  // the earlier conversation was matched as mine at capture time (server lookup): its captured_by text may differ
  assert.equal(
    samePersonSuggestions([{ ...a, captured_by: "booth" }, desk], { eventId: EV, mine, decided: new Set(), known })
      .length,
    1,
  );
});
// @relation(US-212, US-209, scope=range_end)
