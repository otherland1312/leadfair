// @relation(REQ-NF-046, TST-073, US-117-AC1, scope=file)
// extended: the team view and the note log on the phone are a subset of
// RLS + policy, column by column. For a role x event x own/team matrix, the rows a device receives
// (the sync rules evaluated for its API-issued token, as the PowerSync source role on <db>_sync) are
// compared with what the same login may read through the API:
//   leads              own conversations in full (managers: every conversation of their events)
//   team_conversations exactly GET /api/sync/team of the token's team events, only the team-view columns
//   note_entries       entries of those events (team) and of the own conversations, nothing else
//   consent_texts      exactly the published texts
// and the team view never carries score, rating, contact type, consent, signature, card image, e-mail.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  CONSENT_TEXTS_TABLE,
  LEADS_TABLE,
  NOTE_ENTRIES_TABLE,
  TEAM_CONVERSATIONS_TABLE,
  TEAM_VIEW_FORBIDDEN,
} from "@leadfair/sync-core";
import { currentConsentText } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { syncTokenFor } from "../helpers/sync.ts";
import { decodeClaims, syncedRows } from "../helpers/sync-rules.ts";
import { member, NoteDevice, openContractSource, type ContractSource } from "./sync-helpers.ts";

let h: Harness;
let src: ContractSource;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let T1: Ws & { e2: string };
let T2: Ws;
type Login = { name: string; token: string; team: boolean; manager: boolean };
const logins: Login[] = [];
const ids = {
  aOwn: "",
  aDiscarded: "",
  aGone: "",
  bOwn: "",
  e2Conv: "",
  keyConv: "",
  noteByB: "",
  noteByA: "",
  t2Conv: "",
};
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

before(async () => {
  h = await harness();
  const t1 = await h.workspace("TeamView");
  const e2 = await h.call("POST", "/api/events", {
    token: t1.ownerToken,
    body: { slug: "hall-2", name: "Hall 2", questionnaire: { id: "q2", title: "Q2", questions: [] } },
  });
  T1 = { ...t1, e2: e2.json.id };
  T2 = await h.workspace("TeamOther");
  const A = await member(h, T1.ownerToken, "booth_staff", [T1.eventId], "jonas");
  const B = await member(h, T1.ownerToken, "booth_staff", [T1.eventId], "mia");
  const X = await member(h, T1.ownerToken, "expert", [T1.eventId], "expert");
  const S2 = await member(h, T1.ownerToken, "booth_staff", [T1.e2], "hall2");
  const M = await member(h, T1.ownerToken, "event_manager", [T1.eventId], "manager");
  const R = await member(h, T1.ownerToken, "reviewer", [T1.eventId], "reviewer");
  const V = await member(h, T1.ownerToken, "viewer", null, "viewer");
  logins.push(
    { name: "booth_staff A [E1]", token: A.token, team: true, manager: false },
    { name: "booth_staff B [E1]", token: B.token, team: true, manager: false },
    { name: "expert [E1]", token: X.token, team: true, manager: false },
    { name: "booth_staff [E2]", token: S2.token, team: true, manager: false },
    { name: "event_manager [E1]", token: M.token, team: true, manager: true },
    { name: "reviewer [E1]", token: R.token, team: true, manager: false },
    { name: "viewer (all events)", token: V.token, team: true, manager: false },
    { name: "owner", token: T1.ownerToken, team: true, manager: true },
    { name: "device key (all events)", token: T1.deviceKey, team: false, manager: false },
    { name: "other tenant owner", token: T2.ownerToken, team: true, manager: true },
  );
  const dA = new NoteDevice();
  const dB = new NoteDevice();
  // A: a conversation with everything the team view must not carry (consent + signature, card image, rating, type)
  const own = dA.create(T1.eventId, {
    contact: {
      firstName: "Vera",
      lastName: "Visitor",
      email: "vera@visit.test",
      company: "Visit AG",
      phone: "+49 30 1234",
    },
    answers: { budget: true },
  });
  own.patches.push(
    {
      path: "consent",
      value: {
        marketingEmail: true,
        capturedAt: new Date().toISOString(),
        noticeVersion: "v2",
        language: "de",
        signature: "M0 0 L1 1",
      },
      hlc: dA.hlc.now(),
      base: null,
    },
    { path: "cardImage", value: png, hlc: dA.hlc.now(), base: null },
    { path: "rating", value: "A", hlc: dA.hlc.now(), base: null },
    { path: "contactType", value: "customer", hlc: dA.hlc.now(), base: null },
    { path: "visitorLanguage", value: "de", hlc: dA.hlc.now(), base: null },
  );
  const discarded = dA.create(T1.eventId, { contact: { lastName: "Discarded" } });
  const gone = dA.create(T1.eventId, { contact: { lastName: "Gone" } });
  const r1 = await dA.send(h, A.token, [own, discarded, gone]);
  assert.equal(r1.json.applied.length, 3, r1.text);
  await dA.send(h, A.token, [
    dA.edit(discarded.id, { status: "discarded" }),
    dA.edit(gone.id, { deletedAt: new Date().toISOString() }),
  ]);
  const bc = dB.create(T1.eventId, { contact: { firstName: "Ben", lastName: "Other", company: "Other GmbH" } });
  assert.equal((await dB.send(h, B.token, [bc])).json.applied.length, 1);
  // notes: A on its own conversation, B on A's (team append)
  const nA = dA.note(own.id, "asked for the drives catalogue");
  // B appends after it has A's conversation and note on the phone (sync merges A's clock into B's): without that,
  // two fresh devices in the same millisecond order by HLC counter/node, not by who wrote first
  for (const p of nA.patches) dB.hlc.receive(p.hlc);
  const nB = dB.note(own.id, "expert: wants a demo in March");
  assert.equal((await dA.send(h, A.token, [nA])).json.applied.length, 1);
  const rb = await dB.send(h, B.token, [nB]);
  assert.equal(rb.json.applied.length, 1, rb.text);
  const dS = new NoteDevice();
  const e2c = dS.create(T1.e2, { contact: { lastName: "HallTwo" } });
  assert.equal((await dS.send(h, S2.token, [e2c])).json.applied.length, 1);
  const dK = new NoteDevice();
  const kc = dK.create(T1.eventId, { contact: { lastName: "KeyConv" } });
  const kn = dK.note(kc.id, "device key note");
  assert.deepEqual((await dK.send(h, T1.deviceKey, [kc, kn])).json.applied.length, 2);
  const dT = new NoteDevice();
  const tc = dT.create(T2.eventId, { contact: { lastName: "Foreign" } });
  await dT.send(h, T2.deviceKey, [tc]);
  Object.assign(ids, {
    aOwn: own.id,
    aDiscarded: discarded.id,
    aGone: gone.id,
    bOwn: bc.id,
    e2Conv: e2c.id,
    keyConv: kc.id,
    noteByA: nA.id,
    noteByB: nB.id,
    t2Conv: tc.id,
  });
  // @relation(US-117, scope=range_start)
  // Published texts v2 (DE, EN)
  for (const language of ["de", "en"]) {
    const r = await h.call("POST", "/api/consent-notices", {
      token: T1.ownerToken,
      body: {
        purpose: "marketing_email",
        language,
        version: "v2",
        body: `Einwilligung v2 ${language}: Wir senden Ihnen Informationen.`,
      },
    });
    assert.equal(r.status, 201, r.text);
  }
  // @relation(US-117, scope=range_end)
  src = await openContractSource();
});
after(async () => {
  await src?.end();
  await h?.stop();
});

const cols = (t: { columns: { name: string }[] }) => ["id", ...t.columns.map((c) => c.name)].sort();
const norm = (v: unknown) => (v instanceof Date ? v.toISOString() : v === undefined ? null : v);

// @relation(TST-073, REQ-NF-046, US-414, US-216, scope=range_start)
describe("team view and note log are a subset of RLS + policy", () => {
  // @relation(US-414-AC1, US-216-AC1, scope=range_start)
  test("role x event x own/team matrix: every synced row is API-visible; team rows are exactly the team view, with exactly its columns", async () => {
    for (const l of logins) {
      const tok = await syncTokenFor(h, l.token);
      assert.equal(tok.status, 200, `${l.name}: ${tok.text}`);
      const claims = decodeClaims(tok.json.token) as ReturnType<typeof decodeClaims> & { tevs: string[] };
      const rows = await syncedRows(src, claims);
      const apiRes = await h.call("GET", "/api/leads", { token: l.token });
      // experts hold no lead.read (their own conversations come by sync only): an empty API view
      const api = new Map((apiRes.status === 200 ? (apiRes.json as any[]) : []).map((x) => [x.id, x]));
      const ownIds = new Set(
        (
          await h.db.read(claims.tid, (q) =>
            q.query(
              "select id from lead where tenant_id = $1 and captured_by_principal = $2 and event_id = any($3::uuid[])",
              [claims.tid, claims.sub, claims.evs],
            ),
          )
        ).rows.map((r) => r.id as string),
      );
      // team view events = the events in scope for roles with team.read; never for API keys
      assert.deepEqual([...claims.tevs].sort(), l.team ? [...claims.evs].sort() : [], `${l.name}: tevs`);
      const team = rows.get("team_conversations") ?? new Map();
      const expected = new Map<string, Record<string, unknown>>();
      const expectedNotes = new Map<string, Record<string, unknown>>();
      for (const e of claims.tevs) {
        const r = await h.call("GET", `/api/sync/team?event=${e}`, { token: l.token });
        assert.equal(r.status, 200, `${l.name}: ${r.text}`);
        for (const x of r.json.conversations) expected.set(x.id, x);
        for (const x of r.json.notes) expectedNotes.set(x.id, x);
      }
      assert.deepEqual(
        [...team.keys()].sort(),
        [...expected.keys()].sort(),
        `${l.name}: team rows = the API team view`,
      );
      for (const [id, row] of team) {
        assert.equal(row.tenant_id, claims.tid, `${l.name}: foreign tenant`);
        // RLS + policy oracle of the team view is GET /api/sync/team (compared exactly above)
        assert.deepEqual(Object.keys(row).sort(), cols(TEAM_CONVERSATIONS_TABLE), `${l.name}: team columns`);
        for (const c of TEAM_VIEW_FORBIDDEN) assert.equal(c in row, false, `${l.name}: team view carries ${c}`);
        for (const c of Object.keys(row))
          assert.deepEqual(norm(row[c]), norm(expected.get(id)![c]), `${l.name}: ${id}.${c}`);
      }
      // note entries: the team's (tevs) plus the own conversations'; nothing else
      const notes = rows.get("note_entries") ?? new Map();
      // own conversations (also discarded ones) and, for managers, every entry of their events (event_notes)
      const ownNotes = await h.db.read(claims.tid, (q) =>
        q.query(
          `select n.id from note_entry n join lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id where n.tenant_id = $1 and n.deleted_at is null and l.deleted_at is null and l.erased_at is null
             and ((l.captured_by_principal = $2 and l.event_id = any($3::uuid[])) or l.event_id = any($4::uuid[]))`,
          [claims.tid, claims.sub, claims.evs, claims.mevs],
        ),
      );
      const allowed = new Set([...expectedNotes.keys(), ...ownNotes.rows.map((r) => r.id as string)]);
      assert.deepEqual([...notes.keys()].sort(), [...allowed].sort(), `${l.name}: note entries`);
      for (const row of notes.values()) {
        assert.deepEqual(Object.keys(row).sort(), cols(NOTE_ENTRIES_TABLE), `${l.name}: note columns`);
        assert.ok(
          expected.has(row.lead_id as string) ||
            ownIds.has(row.lead_id as string) ||
            (l.manager && api.has(row.lead_id as string)),
          `${l.name}: note of a conversation outside the team view, the own conversations and the managed events`,
        );
      }
      // leads keep the base sync rule (own / managers' events) and carry the conversation columns
      for (const row of (rows.get("leads") ?? new Map()).values()) {
        assert.deepEqual(Object.keys(row).sort(), cols(LEADS_TABLE), `${l.name}: lead columns`);
        assert.ok(api.has(row.id as string) || ownIds.has(row.id as string), `${l.name}: lead outside RLS + policy`);
      }
      for (const row of (rows.get("consent_texts") ?? new Map()).values())
        assert.deepEqual(Object.keys(row).sort(), cols(CONSENT_TEXTS_TABLE));
    }
  });
  // @relation(US-414-AC1, US-216-AC1, scope=range_end)

  // @relation(US-216-AC1, scope=range_start)
  test("colleague B receives A's conversation with exactly the team-view values: name, company, owner, intention; no score, rating, consent, signature or card image", async () => {
    const B = logins.find((l) => l.name === "booth_staff B [E1]")!;
    const claims = decodeClaims((await syncTokenFor(h, B.token)).json.token);
    const rows = await syncedRows(src, claims);
    const a = rows.get("team_conversations")!.get(ids.aOwn)!;
    assert.equal(a.person_name, "Vera Visitor");
    assert.equal(a.company, "Visit AG");
    assert.match(String(a.owner_label), /^jonas-/);
    assert.equal(a.intention, null, "no intention question in the demo questionnaire: no topic yet");
    assert.ok(a.person_id, "the person link is made on sync");
    const text = JSON.stringify(a);
    for (const bad of ["vera@visit.test", "1234", "M0 0 L1 1", "data:image", "customer", '"A"'])
      assert.ok(!text.includes(bad), `team row leaks ${bad}`);
    assert.equal(rows.get("leads")?.has(ids.aOwn) ?? false, false, "A's conversation is not in B's full leads");
    // the discarded and the tombstoned conversation are not in the team view
    assert.equal(rows.get("team_conversations")!.has(ids.aDiscarded), false);
    assert.equal(rows.get("team_conversations")!.has(ids.aGone), false);
    // both entries of A's conversation reach B, in time order
    const n = [...rows.get("note_entries")!.values()]
      .filter((x) => x.lead_id === ids.aOwn)
      .sort((x, y) => String(x.hlc).localeCompare(String(y.hlc)));
    assert.deepEqual(
      n.map((x) => x.id),
      [ids.noteByA, ids.noteByB],
    );
  });
  // @relation(US-216-AC1, scope=range_end)

  // @relation(US-216-AC2, US-216-AC3, scope=range_start)
  test("a user of another event receives 0 rows of this event; the other tenant none of this tenant", async () => {
    const s2 = logins.find((l) => l.name === "booth_staff [E2]")!;
    const rows = await syncedRows(src, decodeClaims((await syncTokenFor(h, s2.token)).json.token));
    for (const t of ["team_conversations", "note_entries", "leads"])
      for (const r of (rows.get(t) ?? new Map()).values()) assert.equal(r.event_id, T1.e2, `${t}: only E2`);
    assert.deepEqual([...(rows.get("team_conversations") ?? new Map()).keys()], [ids.e2Conv]);
    const other = await syncedRows(src, decodeClaims((await syncTokenFor(h, T2.ownerToken)).json.token));
    for (const t of other.values()) for (const r of t.values()) assert.equal(r.tenant_id, T2.tenantId);
  });
  // @relation(US-216-AC2, US-216-AC3, scope=range_end)

  // @relation(US-414, scope=range_start)
  test("a booth device key: own conversations and own notes only, no team view", async () => {
    const rows = await syncedRows(src, decodeClaims((await syncTokenFor(h, T1.deviceKey)).json.token));
    assert.equal(rows.get("team_conversations")?.size ?? 0, 0);
    assert.deepEqual(
      [...(rows.get("note_entries") ?? new Map()).values()].map((x) => x.lead_id),
      [ids.keyConv],
    );
    assert.deepEqual([...(rows.get("leads") ?? new Map()).keys()], [ids.keyConv]);
  });
  // @relation(US-414, scope=range_end)

  // @relation(US-117-AC1, scope=range_start)
  test("published v2 (DE, EN) reaches the phone word for word, and is the text the phone shows", async () => {
    const A = logins[0]!;
    const rows = [
      ...(
        (await syncedRows(src, decodeClaims((await syncTokenFor(h, A.token)).json.token))).get("consent_texts") ??
        new Map()
      ).values(),
    ];
    const api = (await h.call("GET", "/api/sync/consent-texts", { token: A.token })).json as any[];
    assert.deepEqual(rows.map((r) => r.id).sort(), api.map((r) => r.id).sort(), "exactly the published texts");
    for (const language of ["de", "en"]) {
      const cur = currentConsentText(rows as any[], "marketing_email", language);
      assert.equal(cur?.version, "v2");
      assert.equal(cur?.body, `Einwilligung v2 ${language}: Wir senden Ihnen Informationen.`);
    }
    const other = (await syncedRows(src, decodeClaims((await syncTokenFor(h, T2.ownerToken)).json.token))).get(
      "consent_texts",
    );
    assert.equal(other?.size ?? 0, 0, "texts are per workspace");
  });
  // @relation(US-117-AC1, scope=range_end)

  test("independent oracle: team rows = live conversations of a hand-written role -> events table, read as the app role under RLS; the sync database's team table has no forbidden column", async () => {
    // written by hand from the members created above, not from teamViewEvents()
    const scope: Record<string, string[] | "none"> = {
      "booth_staff A [E1]": [T1.eventId],
      "booth_staff B [E1]": [T1.eventId],
      "expert [E1]": [T1.eventId],
      "booth_staff [E2]": [T1.e2],
      "event_manager [E1]": [T1.eventId],
      "reviewer [E1]": [T1.eventId],
      "viewer (all events)": [T1.eventId, T1.e2],
      owner: [T1.eventId, T1.e2],
      "device key (all events)": "none",
    };
    for (const l of logins.filter((x) => x.name in scope)) {
      const claims = decodeClaims((await syncTokenFor(h, l.token)).json.token);
      const got = [...((await syncedRows(src, claims)).get("team_conversations") ?? new Map()).keys()].sort();
      const ev = scope[l.name]!;
      const want =
        ev === "none"
          ? []
          : (
              await h.db.read(T1.tenantId, (q) =>
                q.query(
                  "select id from lead where event_id = any($1::uuid[]) and deleted_at is null and erased_at is null and status <> 'discarded' order by id",
                  [ev],
                ),
              )
            ).rows
              .map((r) => r.id as string)
              .sort();
      assert.deepEqual(got, want, `${l.name}: team rows`);
    }
    const colsInSyncDb = (
      await src.query(
        "select column_name::text as c from information_schema.columns where table_schema = 'sync' and table_name = 'team_conversation_v'",
      )
    ).rows.map((r) => r.c as string);
    assert.ok(colsInSyncDb.length > 5);
    for (const c of TEAM_VIEW_FORBIDDEN) assert.ok(!colsInSyncDb.includes(c), `sync database team_conversation_v.${c}`);
  });

  test("legacy notes stay with the capturer and the managers; the team sees them only once the author shares them", async () => {
    const A = logins[0]!;
    const B = logins[1]!;
    const M = logins.find((l) => l.name === "event_manager [E1]")!;
    const d = new NoteDevice();
    const c = d.create(T1.eventId, { contact: { lastName: "OldNote" } });
    await d.send(h, A.token, [c, d.edit(c.id, { notes: "private mobile +49 170 5555" })]);
    const legacyId = (
      await h.db.read(T1.tenantId, (q) =>
        q.query("select id from note_entry where lead_id = $1 and origin = 'legacy'", [c.id]),
      )
    ).rows[0].id as string;
    const notesOf = async (token: string) =>
      (await syncedRows(src, decodeClaims((await syncTokenFor(h, token)).json.token))).get("note_entries") ?? new Map();
    assert.ok((await notesOf(A.token)).has(legacyId), "the capturer has it (own_notes)");
    assert.ok((await notesOf(M.token)).has(legacyId), "the manager has it (event_notes)");
    assert.equal((await notesOf(B.token)).has(legacyId), false, "a colleague does not");
    const team = (await h.call("GET", `/api/sync/team?event=${T1.eventId}`, { token: B.token })).json.notes as any[];
    assert.equal(
      team.some((n) => n.id === legacyId),
      false,
      "nor through the API",
    );
    const shared = await d.send(h, A.token, [d.noteShare(legacyId)]);
    assert.equal(shared.json.applied.length, 1, shared.text);
    assert.ok((await notesOf(B.token)).has(legacyId), "shared by its author: now the team sees it");
  });
});
// @relation(TST-073, REQ-NF-046, US-414, US-216, scope=range_end)
