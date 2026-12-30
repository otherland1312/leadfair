// @relation(US-208, US-209, US-210a, US-216, scope=file)
// Conversation model: pure decisions behind the hint label, the
// return-visit picker, the team view and the note log. Node test runner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { personKey, sha256Hex } from "@leadfair/sync-core";
import { intentionOf, LOOKUP_BUDGET_MS } from "@leadfair/domain";
import { noteRuns } from "@leadfair/design-tokens/notes";
import { md5Hex, uuidOf, legacyNoteId } from "./md5.ts";
import {
  captureKeys,
  colleagueHint,
  dedupe,
  isOwnEntry,
  logEntries,
  matchesSearch,
  personLabel,
  privateLegacy,
  returnDecision,
  shortName,
  teamSections,
  teamStrip,
  topicOf,
  userIdOfToken,
  whenLabel,
  type ConversationRef,
  type NoteRowLike,
  type TeamRowData,
} from "./model.ts";
import { lookupPerson, type FetchLike } from "./lookup.ts";

const EVENT = "0190a0a0-0000-7000-8000-00000000e001";
const NOW = new Date("2027-04-21T12:00:00.000Z");
const ref = (id: string, at: string, o: Partial<ConversationRef> = {}): ConversationRef => ({
  id,
  ownerUserId: null,
  ownerLabel: "Jonas Weber",
  capturedAt: at,
  intention: null,
  mine: false,
  ...o,
});

test("md5 and uuidOf equal node's md5 and the migration's _lc_uuid_of layout", () => {
  for (const s of ["", "a", "lc-legacy-note:t:l", "Grüße aus Hannover ✓", "x".repeat(1000)])
    assert.equal(md5Hex(s), createHash("md5").update(s, "utf8").digest("hex"));
  const h = createHash("md5").update("lc-legacy-note:T:L").digest("hex");
  const variant = "89ab"[parseInt(h.slice(16, 18), 16) % 4];
  const expect = `${h.slice(0, 12)}8${h.slice(13, 16)}${variant}${h.slice(17)}`;
  assert.equal(uuidOf("lc-legacy-note:T:L").replace(/-/g, ""), expect);
  assert.match(legacyNoteId("T", "L"), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

// @relation(US-208, scope=range_start)
test("model: the lookup keys are the server's person keys: badge (badge source only) and non-role e-mail", () => {
  assert.deepEqual(captureKeys({ eventId: EVENT, source: "badge", rawQr: " LC-1001 " }), [
    sha256Hex(`badge:${EVENT}:LC-1001`),
  ]);
  assert.deepEqual(
    captureKeys({ eventId: EVENT, source: "qr", rawQr: "BEGIN:VCARD…", email: "Anna.Becker@Example.de" }),
    [personKey("email", "anna.becker@example.de")!],
  );
  assert.deepEqual(
    captureKeys({ eventId: EVENT, source: "card", email: "info@example.de" }),
    [],
    "role addresses are never a key",
  );
  assert.deepEqual(captureKeys({ eventId: EVENT, source: "manual" }), []);
});
// @relation(US-208, scope=range_end)

// @relation(US-208-AC6, scope=range_start)
test('topic = answer to the question flagged `intention`, else null ("no topic yet")', () => {
  const q = {
    questions: [
      { id: "interest", type: "multi" },
      { id: "topic", type: "single", intention: true },
    ],
  };
  assert.equal(topicOf({ intention: null, answers: JSON.stringify({ topic: "Drives" }) }, q), "Drives");
  assert.equal(
    topicOf({ intention: "Service", answers: JSON.stringify({ topic: "Drives" }) }, q),
    "Service",
    "the server's value wins",
  );
  assert.equal(topicOf({ intention: null, answers: JSON.stringify({ interest: ["A"] }) }, q), null);
  assert.equal(
    topicOf(
      { intention: null, answers: JSON.stringify({ topic: "Drives" }) },
      { questions: [{ id: "topic", type: "single" }] },
    ),
    null,
    "no flagged question = no topic",
  );
  assert.equal(intentionOf(q, { topic: "Drives" }), "Drives");
});
// @relation(US-208-AC6, scope=range_end)

// @relation(US-208, scope=range_start)
test("model: the hint names the colleague, time and topic of the latest colleague conversation; never mine or the fresh one", () => {
  const convs = [
    ref("a", "2027-04-21T08:14:00.000Z", { intention: "Drives" }),
    ref("b", "2027-04-21T07:00:00.000Z", { ownerLabel: "Mia Wolf" }),
    ref("fresh", "2027-04-21T11:59:59.000Z"),
    ref("m", "2027-04-21T11:00:00.000Z", { mine: true }),
  ];
  const h = colleagueHint(convs, { freshId: "fresh", lang: "de", now: NOW });
  assert.equal(h?.conversationId, "a");
  assert.equal(h?.name, "Jonas");
  assert.equal(h?.topic, "Drives");
  assert.match(h!.time, /^\d{2}:\d{2}$/);
  assert.equal(colleagueHint([ref("m", "2027-04-21T11:00:00.000Z", { mine: true })], { lang: "en", now: NOW }), null);
  assert.equal(colleagueHint(null, { lang: "en" }), null, "AC3: no answer = no label");
  assert.equal(shortName("booth@demo.test"), "Booth");
  assert.equal(shortName("jonas.weber@demo.test"), "Jonas");
  assert.equal(personLabel("jonas.weber@demo.test"), "Jonas Weber", "people by name, never by e-mail");
  assert.equal(personLabel("Jonas Weber"), "Jonas Weber");
  assert.equal(personLabel("anna.becker0@kessler.example"), "Anna Becker");
  assert.equal(shortName("  "), null);
  assert.match(whenLabel("2027-04-19T08:14:00.000Z", "en", NOW), /\S+ \d{2}:\d{2}/, "another day carries the weekday");
});
// @relation(US-208, scope=range_end)

// @relation(US-208, scope=range_start)
test("model: the lookup gives up after the 1.5 s budget, offline, signed out or on errors: null, no label", async () => {
  assert.equal(LOOKUP_BUDGET_MS, 1500);
  const answer = {
    personId: "0190a0a0-0000-7000-8000-0000000000p1".replace("p", "a"),
    conversations: [
      {
        id: "0190a0a0-0000-7000-8000-000000000c01",
        ownerUserId: null,
        ownerLabel: "Jonas",
        capturedAt: NOW.toISOString(),
        intention: null,
        mine: false,
      },
    ],
    tookMs: 12,
  };
  let body = "";
  const ok: FetchLike = async (_u, init) => {
    body = init.body;
    return { ok: true, status: 200, json: async () => answer };
  };
  const deps = { base: "http://api", token: async () => "tok", online: () => true, fetch: ok };
  const r = await lookupPerson(deps, EVENT, ["k".repeat(64)]);
  assert.equal(r?.conversations[0]?.ownerLabel, "Jonas");
  assert.deepEqual(JSON.parse(body), { event: EVENT, keys: ["k".repeat(64)] }, "keys only, in the body");
  const slow: FetchLike = (_u, init) =>
    new Promise((_res, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
  const t0 = Date.now();
  assert.equal(await lookupPerson({ ...deps, fetch: slow, budgetMs: 80 }, EVENT, ["k"]), null);
  assert.ok(Date.now() - t0 < 500, "gives up at the budget");
  assert.equal(await lookupPerson({ ...deps, online: () => false }, EVENT, ["k"]), null);
  assert.equal(await lookupPerson({ ...deps, token: async () => null }, EVENT, ["k"]), null);
  assert.equal(
    await lookupPerson({ ...deps, fetch: async () => ({ ok: false, status: 429, json: async () => ({}) }) }, EVENT, [
      "k",
    ]),
    null,
  );
  assert.equal(
    await lookupPerson(
      { ...deps, fetch: async () => ({ ok: true, status: 200, json: async () => ({ nonsense: 1 }) }) },
      EVENT,
      ["k"],
    ),
    null,
  );
  assert.equal(await lookupPerson(deps, EVENT, []), null, "no keys, no call");
});
// @relation(US-208, scope=range_end)

// @relation(US-209, scope=range_start)
test("model: return visit: an older own conversation opens the picker (own + colleagues', newest first); within 2 min it is the same capture", () => {
  const nowMs = NOW.getTime();
  const old = ref("mine-tue", "2027-04-19T08:14:00.000Z", { mine: true, intention: "Drives", ownerLabel: "Me" });
  const jonas = ref("jonas-wed", "2027-04-20T13:02:00.000Z", { intention: "Service" });
  const d = returnDecision([old, jonas, ref("fresh", NOW.toISOString(), { mine: true })], { freshId: "fresh", nowMs });
  assert.equal(d.kind, "picker");
  if (d.kind !== "picker") return;
  assert.equal(d.latestMine.id, "mine-tue", "Continue opens the latest of mine");
  assert.deepEqual(
    d.rows.map((r) => r.id),
    ["jonas-wed", "mine-tue"],
  );
  const recent = returnDecision([ref("r", new Date(nowMs - 60_000).toISOString(), { mine: true, onPhone: true })], {
    nowMs,
  });
  assert.deepEqual(recent, { kind: "same_capture", leadId: "r" });
  assert.equal(returnDecision([jonas], { nowMs }).kind, "none", "a colleague's conversation is only the hint label");
  assert.equal(dedupe([ref("x", "t", { mine: true }), ref("x", "t", { intention: "Drives" })])[0]?.mine, true);
});
// @relation(US-209, scope=range_end)

const row = (
  id: string,
  owner: string | null,
  label: string,
  at: string,
  o: Partial<TeamRowData> = {},
): TeamRowData => ({
  id,
  person_name: "Anna Becker",
  company: "Becker GmbH",
  owner_user_id: owner,
  owner_label: label,
  intention: null,
  captured_at: at,
  ...o,
});

// @relation(US-216, scope=range_start)
test("model: the team view lists today's conversations grouped by colleague, mine last; search by name or company over all days", () => {
  const me = { userId: "u-me", label: "Nora" };
  const rows = [
    row("1", "u-j", "Jonas Weber", "2027-04-21T09:00:00.000Z"),
    row("2", "u-j", "Jonas Weber", "2027-04-21T10:00:00.000Z", { person_name: "Jürgen Groß", company: "Straße AG" }),
    row("3", "u-a", "Alex Kim", "2027-04-21T08:00:00.000Z"),
    row("4", "u-me", "Nora", "2027-04-21T08:30:00.000Z"),
    row("5", "u-j", "Jonas Weber", "2027-04-19T08:00:00.000Z", { person_name: "Old Visitor" }),
  ];
  const s = teamSections(rows, { me, query: "", noteCounts: new Map([["2", 3]]), now: NOW });
  assert.deepEqual(
    s.map((g) => [g.ownerLabel, g.mine, g.rows.map((r) => r.id)]),
    [
      ["Alex Kim", false, ["3"]],
      ["Jonas Weber", false, ["2", "1"]],
      ["Nora", true, ["4"]],
    ],
  );
  assert.equal(s[1]!.rows[0]!.notes, 3);
  assert.deepEqual(
    teamSections(rows, { me, query: "jurgen", noteCounts: new Map(), now: NOW }).flatMap((g) =>
      g.rows.map((r) => r.id),
    ),
    ["2"],
    "accent-insensitive",
  );
  assert.deepEqual(
    teamSections(rows, { me, query: "strasse", noteCounts: new Map(), now: NOW }).flatMap((g) =>
      g.rows.map((r) => r.id),
    ),
    ["2"],
    "ß = ss, company",
  );
  assert.deepEqual(
    teamSections(rows, { me, query: "old", noteCounts: new Map(), now: NOW }).flatMap((g) => g.rows.map((r) => r.id)),
    ["5"],
    "search covers every day",
  );
  assert.ok(matchesSearch({ person_name: "Anna Becker", company: null }, "becker anna"));
  assert.ok(!matchesSearch({ person_name: "Anna Becker", company: null }, "becker mia"));
});
// @relation(US-216, scope=range_end)

// @relation(US-216-AC5, US-356, scope=range_start)
test('model: the Team group headers\' "n conversations" are per-person numbers, shown only with the works-council switch (D28)', () => {
  const me = { userId: "u-me", label: "Nora" };
  const rows = [
    row("1", "u-j", "Jonas Weber", "2027-04-21T09:00:00.000Z"),
    row("2", "u-j", "Jonas Weber", "2027-04-21T10:00:00.000Z"),
    row("3", "u-me", "Nora", "2027-04-21T08:30:00.000Z"),
  ];
  const off = teamSections(rows, { me, query: "", noteCounts: new Map(), now: NOW });
  assert.ok(
    off.length === 2 && off.every((g) => g.count === null),
    "default: switch off, no count on any group (mine included)",
  );
  assert.ok(
    teamSections(rows, { me, query: "", noteCounts: new Map(), now: NOW, perPerson: false }).every(
      (g) => g.count === null,
    ),
  );
  const on = teamSections(rows, { me, query: "", noteCounts: new Map(), now: NOW, perPerson: true });
  assert.deepEqual(
    on.map((g) => [g.key, g.count]),
    [
      ["u-j", 2],
      ["me", 1],
    ],
  );
});
// @relation(US-216-AC5, US-356, scope=range_end)

const note = (id: string, o: Partial<NoteRowLike> = {}): NoteRowLike => ({
  id,
  tenant_id: "T",
  lead_id: "L",
  author_user_id: "u-j",
  author_label: "Jonas Weber",
  body: "hi",
  created_at: "2027-04-21T08:00:00.000Z",
  hlc: `00${id}`,
  edited_at: null,
  edit_meta: null,
  ...o,
});

// @relation(US-210a, scope=range_start)
test("model: own entries are the author's only; edited entries keep their marker; legacy entries are private until shared", () => {
  const me = { userId: "u-me", label: "Nora" };
  assert.ok(isOwnEntry({ author_user_id: "u-me", author_label: "x", edit_meta: null }, me));
  assert.ok(
    !isOwnEntry({ author_user_id: "u-j", author_label: "Nora", edit_meta: "{}" }, me),
    "the server's author wins over the label",
  );
  assert.ok(
    isOwnEntry({ author_user_id: null, author_label: null, edit_meta: '{"m":1}' }, me),
    "written here, not uploaded yet",
  );
  assert.ok(isOwnEntry({ author_user_id: null, author_label: "Nora", edit_meta: null }, me), "device key: by label");
  assert.ok(
    !isOwnEntry({ author_user_id: "u-me", author_label: null, edit_meta: null }, { userId: null, label: "Nora" }),
    "unknown me: never claims a user's entry",
  );
  const legacyId = legacyNoteId("T", "L");
  const rows = [
    note("1"),
    note("2", { author_user_id: "u-me", author_label: "Nora", edited_at: "2027-04-21T09:00:00.000Z" }),
    note(legacyId, { author_user_id: "u-me", hlc: "000" }),
    note("3", { author_user_id: null, author_label: null, edit_meta: "{}", hlc: "003" }),
  ];
  const e = logEntries(rows, { me, pending: new Set(["3"]), youLabel: "You", unknownLabel: "Colleague" });
  assert.deepEqual(
    e.map((x) => [x.own, x.authorId, x.authorName, !!x.pending, x.legacy]),
    [
      [false, "u-j", "Jonas Weber", false, false],
      [true, "me", "You", false, false],
      [true, "me", "You", false, true],
      [true, "me", "You", true, false],
    ],
  );
  assert.equal(e[1]!.editedAt, "2027-04-21T09:00:00.000Z");
  assert.equal(privateLegacy(e, new Set())?.id, legacyId);
  assert.equal(privateLegacy(e, new Set([legacyId])), null);
  // the DS log orders by creation HLC and marks own runs with meId "me"
  const runs = noteRuns(e, "me");
  assert.deepEqual(
    runs.map((r) => [r.entry.id, r.own]),
    [
      [legacyId, true],
      ["1", false],
      ["2", true],
      ["3", true],
    ],
  );
});
// @relation(US-210a, scope=range_end)

test("the user id comes from the sync token's subject; device keys have none", () => {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.equal(
    userIdOfToken(`h.${enc({ sub: "user:0190A0A0-0000-7000-8000-00000000AAAA", tid: "t" })}.s`),
    "0190a0a0-0000-7000-8000-00000000aaaa",
  );
  assert.equal(userIdOfToken(`h.${enc({ sub: "apikey:0190a0a0-0000-7000-8000-00000000aaaa" })}.s`), null);
  assert.equal(userIdOfToken(`h.${enc({ sub: "user:x", label: "Jürgen" })}.s`), null);
  assert.equal(userIdOfToken("garbage"), null);
});

// ---------------------------------------------------------------- matching, moving and naming rules
import { clearlySameVisitor, movePlan, namesCompatible, verifiedRefs, type FreshLead } from "./model.ts";

const lead = (o: Partial<FreshLead> = {}): FreshLead => ({
  id: "f",
  source: "badge",
  raw_qr: null,
  email: null,
  first_name: null,
  last_name: null,
  rating: null,
  contact_type: null,
  card_image: null,
  consent: null,
  notes: null,
  answers: "{}",
  company: null,
  job_title: null,
  phone: null,
  mobile: null,
  website: null,
  street: null,
  city: null,
  zip: null,
  country: null,
  ...o,
});

// @relation(US-209, scope=range_start)
test("namesCompatible equals migration 0700 _lc_names_compatible", () => {
  // cases written from the SQL: last names must not contradict; first names equal, or one an initial of the other
  const cases: [string | null, string | null, string | null, string | null, boolean][] = [
    ["Anna", "Becker", "Anna", "Becker", true],
    ["anna", "becker ", "Anna", "Becker", true],
    ["A.", "Becker", "Anna", "Becker", true],
    ["M", "Muster", "Max", "Muster", true],
    [null, null, "Anna", "Becker", true],
    ["Anna", null, null, "Becker", true],
    ["Max", "Muster", "Erika", "Beispiel", false],
    ["Otto", "Fremd", "Lina", "Hahn", false],
    ["Anna", "Becker", "Anne", "Becker", false],
    ["Anna", "Becker", "Anna", "Beck", false],
    ["Jo", "Weber", "Jonas", "Weber", false],
  ];
  for (const [f1, l1, f2, l2, want] of cases)
    assert.equal(namesCompatible(f1, l1, f2, l2), want, `${f1} ${l1} ~ ${f2} ${l2}`);
});
// @relation(US-209, scope=range_end)

// @relation(US-209, US-208, scope=range_start)
test("the local match is the server's clearly-the-same-visitor rule: role addresses never, names must agree, badge per event", () => {
  const max = lead({ source: "qr", email: "info@acme.example", first_name: "Max", last_name: "Muster" });
  const erika = lead({ source: "qr", email: "info@acme.example", first_name: "Erika", last_name: "Beispiel" });
  assert.equal(clearlySameVisitor(erika, max, EVENT), false, "a role address is no person key");
  assert.equal(
    clearlySameVisitor(
      lead({ source: "qr", email: "info@acme.example", first_name: "Max", last_name: "Muster" }),
      max,
      EVENT,
    ),
    false,
    "not even with the same name",
  );
  const otto = lead({ source: "qr", email: "lina.hahn@x.example", first_name: "Otto", last_name: "Fremd" });
  const lina = lead({
    source: "badge",
    raw_qr: "X",
    email: "lina.hahn@x.example",
    first_name: "Lina",
    last_name: "Hahn",
  });
  assert.equal(clearlySameVisitor(lina, otto, EVENT), false, "same e-mail, incompatible names");
  assert.equal(
    clearlySameVisitor(lead({ email: "Lina.Hahn@x.example", first_name: "L.", last_name: "Hahn" }), lina, EVENT),
    true,
  );
  const b1 = lead({ source: "badge", raw_qr: "HM27-1" });
  assert.equal(
    clearlySameVisitor(lead({ source: "badge", raw_qr: "HM27-1" }), b1, EVENT),
    true,
    "same badge, this event",
  );
  assert.equal(
    clearlySameVisitor(lead({ source: "qr", raw_qr: "HM27-1" }), b1, EVENT),
    false,
    "raw_qr only counts for badge captures",
  );
  // lookup rows: kept only when the phone sees the visitor's name and it agrees; unverifiable rows are dropped
  const refs = [
    ref("otto", NOW.toISOString(), { mine: true }),
    ref("unknown", NOW.toISOString()),
    ref("lina", NOW.toISOString()),
  ];
  const v = verifiedRefs(
    refs,
    new Map([
      ["otto", "Otto Fremd"],
      ["lina", "Lina Hahn"],
    ]),
    { first_name: "Lina", last_name: "Hahn" },
  );
  assert.deepEqual(
    v?.map((r) => [r.id, r.personName]),
    [["lina", "Lina Hahn"]],
  );
});
// @relation(US-209, US-208, scope=range_end)

// @relation(US-208, US-209, scope=range_start)
test("nothing captured vanishes: a fresh capture moves only when it adds nothing that would be lost", () => {
  const mine = lead({ id: "t", first_name: "Anna", last_name: "Becker", email: "anna@x.example", rating: "B" });
  // complement-only into my conversation: empty fields fill, then the fresh one goes
  assert.deepEqual(
    movePlan(lead({ first_name: "Anna", last_name: "Becker", phone: "+49 1", contact_type: "customer" }), {
      noteCount: 0,
      target: { kind: "own", row: mine },
    }),
    { kind: "move", contact: { phone: "+49 1" }, rating: null, contactType: "customer" },
  );
  const keep = (f: Partial<FreshLead>, notes = 0) =>
    movePlan(lead(f), { noteCount: notes, target: { kind: "own", row: mine } });
  assert.deepEqual(
    keep({ source: "card", card_image: "leadfaircard://1" }),
    { kind: "keep", reasons: ["card"] },
    "a card photo + OCR fields stay",
  );
  assert.deepEqual(
    keep({ consent: '{"marketingEmail":true}' }),
    { kind: "keep", reasons: ["consent"] },
    "consent is never moved",
  );
  assert.deepEqual(
    keep({ rating: "A" }),
    { kind: "keep", reasons: ["rating"] },
    "a rating that contradicts the target stays",
  );
  assert.deepEqual(keep({}, 1), { kind: "keep", reasons: ["notes"] });
  assert.deepEqual(keep({ answers: '{"topic":"Drives"}' }), { kind: "keep", reasons: ["answers"] });
  assert.deepEqual(keep({ phone: "1", company: "Other GmbH" }).kind, "move", "an empty target field takes the value");
  // a colleague's conversation takes nothing: only a bare re-read of the badge may go
  const col = (f: Partial<FreshLead>) =>
    movePlan(lead(f), {
      noteCount: 0,
      target: { kind: "colleague", personName: "Anna Becker", company: "Becker GmbH" },
    });
  assert.equal(
    col({ first_name: "Anna", last_name: "Becker", email: "anna@x.example", company: "Becker GmbH" }).kind,
    "move",
  );
  assert.deepEqual(
    col({ first_name: "Anna", last_name: "Becker", rating: "A" }),
    { kind: "keep", reasons: ["rating"] },
    "rating A tapped before Add is kept",
  );
  assert.deepEqual(col({ first_name: "Anna", phone: "+49" }), { kind: "keep", reasons: ["fields"] });
});
// @relation(US-208, US-209, scope=range_end)

test("names: never an initial or a title alone; role mailboxes and device keys are no person", () => {
  assert.equal(personLabel("m.schulz@demo.test"), "M. Schulz");
  assert.equal(shortName("m.schulz@demo.test"), "M. Schulz", "never 'M'");
  assert.equal(shortName("j.weber@x.de"), "J. Weber");
  assert.equal(shortName("Dr. Jonas Weber"), "Dr. Jonas Weber");
  assert.equal(shortName("Jonas Weber"), "Jonas");
  assert.equal(personLabel("info@acme.example"), null);
  assert.equal(personLabel("booth-device (seed)"), null);
});

test("own entries are recognised by the login label until the user id is known", () => {
  assert.ok(
    isOwnEntry({ author_user_id: "u-me", author_label: "Nora", edit_meta: null }, { userId: null, label: "Nora" }),
  );
});

test("the same capture is only my capture on this phone", () => {
  const nowMs = NOW.getTime();
  const recent = new Date(nowMs - 60_000).toISOString();
  assert.equal(returnDecision([ref("r", recent, { mine: true, onPhone: true })], { nowMs }).kind, "same_capture");
  assert.equal(
    returnDecision([ref("r", recent, { mine: true })], { nowMs }).kind,
    "picker",
    "my other phone: the picker, not a silent same capture",
  );
});

import { isConversationId, knownConversation, rememberConversation } from "./fallback.ts";
// @relation(US-210a, scope=range_start)
test("links carry no header text: ids are validated, the fallback comes only from memory", () => {
  assert.ok(isConversationId("01a22366-fab2-7557-8898-88a2cfef9b06"));
  for (const bad of ["team", "x' OR 1=1", "", undefined, ["a"], "01a22366-fab2-7557-8898-88a2cfef9b06/../x"])
    assert.equal(isConversationId(bad), false);
  assert.equal(knownConversation("01a22366-fab2-7557-8898-88a2cfef9b06"), undefined, "a link alone knows nothing");
  rememberConversation("01a22366-fab2-7557-8898-88a2cfef9b06", {
    personName: "Lea Sauer",
    ownerLabel: "jonas.weber@demo.test",
    topic: "Service",
    capturedAt: null,
  });
  assert.equal(knownConversation("01a22366-fab2-7557-8898-88a2cfef9b06")?.personName, "Lea Sauer");
});
// @relation(US-210a, scope=range_end)

// @relation(US-208-AC2, scope=range_start)
test("a lookup row the phone cannot see is kept only when the server checked the names", async () => {
  const { verifiedRefs } = await import("./model.ts");
  const fresh = { first_name: "Noah", last_name: "Lang" };
  const unseen = ref("c1", "2027-04-21T10:00:00.000Z", { nameChecked: true });
  assert.deepEqual(
    verifiedRefs([unseen], new Map(), fresh)?.map((r) => [r.id, r.personName]),
    [["c1", "Noah Lang"]],
  );
  assert.deepEqual(verifiedRefs([ref("c2", "2027-04-21T10:00:00.000Z", { nameChecked: false })], new Map(), fresh), []);
  assert.deepEqual(
    verifiedRefs([ref("c3", "2027-04-21T10:00:00.000Z")], new Map(), fresh),
    [],
    "older servers: unverifiable rows are still dropped",
  );
  assert.deepEqual(
    verifiedRefs(
      [ref("c4", "2027-04-21T10:00:00.000Z", { nameChecked: false })],
      new Map([["c4", "Noah Lang"]]),
      fresh,
    ),
    [],
    "a server 'no' wins",
  );
});
// @relation(US-208-AC2, scope=range_end)

// @relation(US-216-AC5, US-356, scope=range_start)
test("D28 the Team tab's member strip: event team members (name, role) me first, owners of today's conversations added; tap keys match the list groups; counts only with the works-council switch", () => {
  const now = new Date("2027-04-20T15:00:00");
  const me = { userId: "u-me", label: "nora@demo.test" };
  const members = [
    { userId: "u-jonas", displayName: "Jonas Krause", label: "jonas@demo.test", role: "booth_staff" },
    { userId: "u-me", displayName: null, label: "nora@demo.test", role: "booth_staff" },
    { userId: "u-anna", displayName: null, label: "anna.becker@demo.test", role: "expert" },
  ];
  const row = (id: string, owner: string | null, label: string, at: string): TeamRowData => ({
    id,
    person_name: "P",
    company: null,
    owner_user_id: owner,
    owner_label: label,
    intention: null,
    captured_at: at,
  });
  const rows = [
    row("1", "u-jonas", "Jonas Krause", "2027-04-20T10:00:00"),
    row("2", "u-jonas", "Jonas Krause", "2027-04-20T11:00:00"),
    row("3", "u-jonas", "Jonas Krause", "2027-04-19T11:00:00"), // yesterday: not counted
    row("4", "u-mgr", "lena.manager@demo.test", "2027-04-20T12:00:00"), // not in the member list (a manager)
    row("5", "u-me", "nora@demo.test", "2027-04-20T09:00:00"),
  ];
  const off = teamStrip(members, rows, { me, perPerson: false, now });
  assert.deepEqual(
    off.map((e) => [e.key, e.name, e.role, e.me]),
    [
      ["me", "Nora", "booth_staff", true],
      ["u-anna", "Anna Becker", "expert", false],
      ["u-jonas", "Jonas Krause", "booth_staff", false],
      ["u-mgr", "Lena Manager", null, false],
    ],
  );
  assert.ok(
    off.every((e) => e.count === null),
    "no per-person numbers unless switched on",
  );
  // the keys are teamSections' group keys, so a tap filters the list to that colleague
  const groups = teamSections(rows, { me, query: "", noteCounts: new Map(), now }).map((g) => g.key);
  for (const g of groups)
    assert.ok(
      off.some((e) => e.key === g),
      `group ${g} has a strip entry`,
    );
  const on = teamStrip(members, rows, { me, perPerson: true, now });
  assert.deepEqual(
    on.map((e) => [e.key, e.count]),
    [
      ["me", 1],
      ["u-anna", 0],
      ["u-jonas", 2],
      ["u-mgr", 1],
    ],
  );
});
// @relation(US-216-AC5, US-356, scope=range_end)
