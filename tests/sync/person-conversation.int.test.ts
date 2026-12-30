// @relation(US-208, US-209, scope=file)
// The person is deduplicated, the conversation is not. Server-side ACs:
// the online person lookup for the duplicate hint, the same-capture rule (<= 2 min, same phone and
// login, another source), 0 duplicate persons over a 20-rescan script, persons that merge when a
// conversation bridges them, and the derived conversation columns (intention, owner, rating, type).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { personKey } from "@leadfair/sync-core";
import { LOOKUP_BUDGET_MS } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice } from "./sync-helpers.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws & { e2: string };
let jonas: Awaited<ReturnType<typeof member>>;
let mia: Awaited<ReturnType<typeof member>>;
let other: Awaited<ReturnType<typeof member>>;

const q = async (sql: string, p: unknown[] = []) => (await h.db.read(ws.tenantId, (c) => c.query(sql, p))).rows;
const lookup = (token: string, eventId: string, keys: string[]) =>
  h.call("POST", "/api/sync/person-lookup", { token, body: { event: eventId, keys } });

before(async () => {
  h = await harness();
  const w = await h.workspace("Persons");
  // @relation(US-112, scope=range_start)
  // a questionnaire with the intention flag on a single-choice question
  const e2 = await h.call("POST", "/api/events", {
    token: w.ownerToken,
    body: {
      slug: "topics",
      name: "Topics",
      questionnaire: {
        id: "qt",
        title: "QT",
        questions: [
          { id: "topic", label: "Topic", type: "single", options: ["Drives", "Sensors"], intention: true },
          { id: "note", label: "Note", type: "text" },
        ],
      },
    },
  });
  // @relation(US-112, scope=range_end)
  assert.equal(e2.status, 201, e2.text);
  ws = { ...w, e2: e2.json.id };
  jonas = await member(h, ws.ownerToken, "booth_staff", [ws.eventId, ws.e2], "jonas");
  mia = await member(h, ws.ownerToken, "booth_staff", [ws.eventId, ws.e2], "mia");
  other = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "elsewhere");
});
after(async () => h?.stop());

describe("person vs conversation", () => {
  // @relation(US-208-AC1, scope=range_start)
  test("colleague A captured V and synced; my online lookup answers within 1.5 s with A's name, time and intention", async () => {
    const dA = new NoteDevice();
    const c = dA.create(ws.e2, {
      contact: { firstName: "Vera", lastName: "Lookup", email: "Vera.Lookup@Visit.test " },
      answers: { topic: "Drives" },
    });
    assert.equal((await dA.send(h, jonas.token, [c])).json.applied.length, 1);
    const key = personKey("email", "vera.lookup@visit.test")!;
    const times: number[] = [];
    let last: any;
    for (let i = 0; i < 10; i++) {
      const t0 = performance.now();
      const r = await lookup(mia.token, ws.e2, [key]);
      times.push(performance.now() - t0);
      assert.equal(r.status, 200, r.text);
      last = r.json;
    }
    times.sort((a, b) => a - b);
    assert.ok(times[8]! < LOOKUP_BUDGET_MS, `p90 ${times[8]} ms within ${LOOKUP_BUDGET_MS} ms`);
    assert.equal(last.conversations.length, 1);
    const hit = last.conversations[0];
    assert.equal(hit.id, c.id);
    assert.match(hit.ownerLabel, /^jonas-/);
    assert.equal(hit.intention, "Drives");
    assert.ok(Date.parse(hit.capturedAt) > 0);
    assert.equal(hit.mine, false);
    assert.ok(last.personId);
    // a badge key of another event, an unknown e-mail, or a user outside the event: nothing
    assert.equal(
      (await lookup(mia.token, ws.e2, [personKey("email", "nobody@visit.test")!])).json.conversations.length,
      0,
    );
    assert.equal((await lookup(other.token, ws.e2, [key])).status, 403, "the event is outside the caller's scope");
    assert.equal(
      (await lookup(mia.token, ws.eventId, [key])).json.conversations.length,
      0,
      "lookups are per event (this fair)",
    );
    assert.equal(
      (
        await h.call("POST", "/api/sync/person-lookup", {
          token: mia.token,
          body: { event: ws.e2, keys: ["vera@visit.test"] },
        })
      ).status,
      400,
      "only hashed keys",
    );
    assert.equal(
      (await h.call("GET", `/api/sync/person-lookup?event=${ws.e2}&key=${key}`, { token: mia.token })).status,
      404,
      "no GET: keys never travel in a URL",
    );
  });
  // @relation(US-208-AC1, scope=range_end)

  // @relation(US-208-AC1, scope=range_start)
  test("the lookup checks the fresh capture's name against the person: a colleague's conversation the phone has not synced yet can still be labelled", async () => {
    const dA = new NoteDevice();
    const c = dA.create(ws.e2, {
      contact: { firstName: "Noah", lastName: "Lang", email: "noah.lang@visit.test" },
      answers: { topic: "Sensors" },
    });
    assert.equal((await dA.send(h, jonas.token, [c])).json.applied.length, 1);
    const key = personKey("email", "noah.lang@visit.test")!;
    const ask = (name?: { first: string | null; last: string | null }) =>
      h.call("POST", "/api/sync/person-lookup", {
        token: mia.token,
        body: { event: ws.e2, keys: [key], ...(name ? { name } : {}) },
      });
    const same = (await ask({ first: "Noah", last: "Lang" })).json.conversations.find((x: any) => x.id === c.id);
    assert.equal(same.nameChecked, true, "same visitor: the label may show without the colleague's row on the phone");
    const other = (await ask({ first: "Otto", last: "Fremd" })).json.conversations.find((x: any) => x.id === c.id);
    assert.equal(other.nameChecked, false, "another name under the same address: never another visitor's topic");
    assert.equal(
      (await ask()).json.conversations.find((x: any) => x.id === c.id).nameChecked,
      undefined,
      "older phones: unchanged answer",
    );
    assert.equal(
      (await ask({ first: null, last: null })).json.conversations.find((x: any) => x.id === c.id).nameChecked,
      undefined,
      "no name on the card yet: not checked",
    );
  });
  // @relation(US-208-AC1, scope=range_end)

  // @relation(US-208-AC6, scope=range_start)
  test("intention = the answer to the flagged question, else no topic (server column)", async () => {
    const d = new NoteDevice();
    const a = d.create(ws.e2, { contact: { lastName: "Topic" }, answers: { topic: "Sensors" } });
    const b = d.create(ws.e2, { contact: { lastName: "NoTopic" }, answers: { note: "x" } });
    const c = d.create(ws.eventId, { contact: { lastName: "NoFlag" }, answers: { interest: ["Drives"] } });
    await d.send(h, jonas.token, [a, b, c]);
    const rows = await q("select id, intention from lead where id = any($1::uuid[])", [[a.id, b.id, c.id]]);
    const by = Object.fromEntries(rows.map((r) => [r.id, r.intention]));
    assert.deepEqual([by[a.id], by[b.id], by[c.id]], ["Sensors", null, null]);
    await d.send(h, jonas.token, [d.edit(b.id, { "answers.topic": "Drives" })]);
    assert.equal(
      (await q("select intention from lead where id = $1", [b.id]))[0].intention,
      "Drives",
      "follows the answer",
    );
  });
  // @relation(US-208-AC6, scope=range_end)

  test("two colleagues, same visitor, different intentions: two conversations, one person; the server never merges them", async () => {
    const dA = new NoteDevice();
    const dB = new NoteDevice();
    const a = dA.create(ws.e2, {
      contact: { firstName: "Tom", lastName: "Twice", email: "tom@twice.test" },
      answers: { topic: "Drives" },
    });
    const b = dB.create(ws.e2, {
      contact: { firstName: "Tom", lastName: "Twice", email: "TOM@twice.test" },
      answers: { topic: "Sensors" },
    });
    await dA.send(h, jonas.token, [a]);
    await dB.send(h, mia.token, [b]);
    const rows = await q(
      "select id, person_id, deleted_at, intention from lead where id = any($1::uuid[]) order by intention",
      [[a.id, b.id]],
    );
    assert.equal(rows.length, 2);
    assert.ok(
      rows.every((r) => r.deleted_at === null),
      "both conversations live",
    );
    assert.equal(rows[0].person_id, rows[1].person_id, "one person");
    const p = (await q("select emails from person where id = $1", [rows[0].person_id]))[0];
    assert.deepEqual(p.emails, ["tom@twice.test"]);
    const look = await lookup(jonas.token, ws.e2, [personKey("email", "tom@twice.test")!]);
    assert.deepEqual(look.json.conversations.map((x: any) => [x.intention, x.mine]).sort(), [
      ["Drives", true],
      ["Sensors", false],
    ]);
  });

  // @relation(US-209-AC4, scope=range_start)
  test("a 20-rescan script creates 0 duplicate persons (badge, QR, card, type-in; two phones; two people)", async () => {
    const badge = "LC-RESCAN-0042";
    const email = "rescan@visit.test";
    const devices = [new NoteDevice(), new NoteDevice()];
    const people = [jonas, mia];
    const sources = ["badge", "qr", "card", "manual"] as const;
    const created: string[] = [];
    for (let i = 0; i < 20; i++) {
      const src = sources[i % 4]!;
      const d = devices[i % 2]!;
      // captures spread over the day (no same-capture attach): each rescan is its own conversation
      const at = new Date(Date.now() - (20 - i) * 10 * 60_000).toISOString();
      const contact: Record<string, string> =
        i % 4 === 0 ? {} : { lastName: "Rescan", email: i % 3 ? email : ` ${email.toUpperCase()} ` };
      const m = d.create(ws.eventId, {
        source: src,
        contact,
        capturedAt: at,
        ...(src === "badge" ? { rawQr: badge } : {}),
      });
      // the badge-only scans carry no e-mail: their person is joined by a later scan with both keys
      if (i === 4) m.patches.push({ path: "contact.email", value: email, hlc: d.hlc.now(), base: null });
      const r = await d.send(h, people[i % 2]!.token, [m]);
      assert.equal(r.json.applied.length, 1, r.text);
      created.push(m.id);
    }
    const persons = await q("select distinct person_id from lead where id = any($1::uuid[])", [created]);
    assert.equal(persons.length, 1, `one person for 20 rescans, got ${persons.length}`);
    assert.equal(
      (await q("select count(*)::int as n from lead where id = any($1::uuid[]) and deleted_at is null", [created]))[0]
        .n,
      20,
      "20 conversations, none merged",
    );
    const keys = await q("select kind from person_key where person_id = $1 order by kind", [persons[0].person_id]);
    assert.deepEqual(
      keys.map((k) => k.kind),
      ["badge", "email"],
    );
    assert.equal(
      (
        await q(
          "select count(*)::int as n from person p where exists (select 1 from person_key k where k.person_id = p.id and k.key = $1)",
          [personKey("email", email)],
        )
      )[0].n,
      1,
    );
  });
  // @relation(US-209-AC4, scope=range_end)

  test("a conversation that bridges two persons merges them (keys and conversations move to the older one)", async () => {
    const d = new NoteDevice();
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const byBadge = d.create(ws.eventId, { source: "badge", rawQr: "LC-BRIDGE-7", capturedAt: at(60) });
    const byMail = d.create(ws.eventId, {
      contact: { lastName: "Bridge", email: "bridge@visit.test" },
      capturedAt: at(50),
    });
    await d.send(h, jonas.token, [byBadge, byMail]);
    const [p1, p2] = (
      await q("select person_id from lead where id = any($1::uuid[]) order by captured_at", [[byBadge.id, byMail.id]])
    ).map((r) => r.person_id);
    assert.notEqual(p1, p2, "no shared key yet");
    // the badge provider (or the visitor) gives the e-mail on the badge conversation: bridge
    const bridged = await d.send(h, jonas.token, [d.edit(byBadge.id, { "contact.email": "bridge@visit.test" })]);
    assert.equal(bridged.json.applied.length, 1, bridged.text);
    const after = (await q("select person_id from lead where id = any($1::uuid[])", [[byBadge.id, byMail.id]])).map(
      (r) => r.person_id,
    );
    assert.equal(new Set(after).size, 1);
    assert.equal(
      (await q("select count(*)::int as n from person where id = any($1::uuid[])", [[p1, p2]]))[0].n,
      1,
      "the merged person is gone",
    );
    // upserts of existing conversations never leave a person without conversations behind
    assert.equal(
      (
        await q(
          "select count(*)::int as n from person p where not exists (select 1 from lead l where l.tenant_id = p.tenant_id and l.person_id = p.id)",
        )
      )[0].n,
      0,
      "no orphan persons",
    );
  });

  // @relation(US-208-AC7, scope=range_start)
  test("the same person scanned twice by me within 2 min (badge then card) attaches silently to the same conversation", async () => {
    const d = new NoteDevice();
    const badge = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LC-SAME-1",
      contact: { firstName: "Sam", email: "sam@same.test" },
      capturedAt: new Date(Date.now() - 30_000).toISOString(),
    });
    await d.send(h, jonas.token, [badge]);
    const card = d.create(ws.eventId, {
      source: "card",
      contact: { firstName: "Sam", lastName: "Same", email: "sam@same.test", company: "Same AG" },
    });
    const note = d.note(card.id, "card side note");
    const r = await d.send(h, jonas.token, [card, note]);
    assert.equal(r.json.applied[0].attached_to, badge.id, r.text);
    const rows = Object.fromEntries(
      (
        await q("select id, deleted_at, attached_to, contact from lead where id = any($1::uuid[])", [
          [badge.id, card.id],
        ])
      ).map((x) => [x.id, x]),
    );
    assert.ok(
      rows[card.id].deleted_at && rows[card.id].attached_to === badge.id,
      "the second capture is tombstoned and points to the first",
    );
    assert.equal(rows[badge.id].deleted_at, null);
    assert.deepEqual(
      [rows[badge.id].contact.lastName, rows[badge.id].contact.company],
      ["Same", "Same AG"],
      "complemented",
    );
    assert.equal(rows[badge.id].contact.firstName, "Sam");
    assert.equal(
      (await q("select lead_id from note_entry where id = $1", [note.id]))[0].lead_id,
      badge.id,
      "the note moved to the first conversation",
    );
    // later edits never attach or complement again (only the first capture decides)
    await d.send(h, jonas.token, [d.edit(card.id, { "contact.jobTitle": "CTO" })]);
    assert.equal((await q("select contact from lead where id = $1", [badge.id]))[0].contact.jobTitle, undefined);
  });
  // @relation(US-208-AC7, scope=range_end)

  // @relation(US-208-AC7, scope=range_start)
  test("counter-cases: > 2 min, another colleague, another phone or the same source stay separate conversations", async () => {
    const d = new NoteDevice();
    const first = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LC-SEP-1",
      contact: { email: "sep@visit.test" },
      capturedAt: new Date(Date.now() - 5 * 60_000).toISOString(),
    });
    await d.send(h, jonas.token, [first]);
    const late = d.create(ws.eventId, { source: "card", contact: { email: "sep@visit.test" } });
    const colleague = new NoteDevice();
    const byMia = colleague.create(ws.eventId, { source: "card", contact: { email: "sep@visit.test" } });
    const r1 = await d.send(h, jonas.token, [late]);
    const r2 = await colleague.send(h, mia.token, [byMia]);
    assert.equal(r1.json.applied[0].attached_to, undefined);
    assert.equal(r2.json.applied[0].attached_to, undefined);
    const same = d.create(ws.eventId, { source: "card", contact: { email: "sep@visit.test" } });
    assert.equal(
      (await d.send(h, jonas.token, [same])).json.applied[0].attached_to,
      undefined,
      "same source twice: device dedupe, not this rule",
    );
    const live = await q("select count(*)::int as n from lead where id = any($1::uuid[]) and deleted_at is null", [
      [first.id, late.id, byMia.id, same.id],
    ]);
    assert.equal(live[0].n, 4);
  });
  // @relation(US-208-AC7, scope=range_end)

  // @relation(US-218, US-219, scope=range_start)
  test("rating, contact type and visitor language are stored per conversation and reach the own device", async () => {
    const d = new NoteDevice();
    const c = d.create(ws.eventId, { contact: { lastName: "Rated" } });
    c.patches.push(
      { path: "rating", value: "B", hlc: d.hlc.now(), base: null },
      { path: "contactType", value: "press", hlc: d.hlc.now(), base: null },
      { path: "visitorLanguage", value: "pt-BR", hlc: d.hlc.now(), base: null },
    );
    await d.send(h, jonas.token, [c]);
    await d.send(h, jonas.token, [d.edit(c.id, { rating: "A" })]);
    const row = (
      await q("select rating, contact_type, visitor_language, owner_user_id, owner_label from lead where id = $1", [
        c.id,
      ])
    )[0];
    assert.deepEqual([row.rating, row.contact_type, row.visitor_language], ["A", "press", "pt-BR"]);
    assert.equal(`user:${row.owner_user_id}`, jonas.ref, "owner = the capturing user");
    // any level key is accepted (the scale may change while a phone is offline); a malformed value is not
    const bad = await d.send(h, jonas.token, [d.edit(c.id, { rating: "not a key!" })]);
    assert.deepEqual(
      bad.json.applied[0].dropped.map((x: any) => x.code),
      ["invalid_value"],
    );
  });
  // @relation(US-218, US-219, scope=range_end)

  // @relation(US-208-AC7, scope=range_start)
  test("colleagues with one role address (sales@) on their cards: no attach, no shared person, no consent copied", async () => {
    const d = new NoteDevice();
    const erika = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LC-ERIKA",
      contact: { firstName: "Erika", lastName: "Muster", email: "sales@corp.test" },
      capturedAt: new Date(Date.now() - 90_000).toISOString(),
    });
    erika.patches.push({
      path: "consent",
      value: { marketingEmail: true, capturedAt: new Date().toISOString(), noticeVersion: "v1" },
      hlc: d.hlc.now(),
      base: null,
    });
    await d.send(h, jonas.token, [erika]);
    const frank = d.create(ws.eventId, {
      source: "card",
      contact: { firstName: "Frank", lastName: "Fischer", email: "Sales@Corp.test", phone: "+49 30 999" },
    });
    const r = await d.send(h, jonas.token, [frank]);
    assert.equal(r.json.applied[0].attached_to, undefined, "a role address is never evidence of the same visitor");
    const rows = Object.fromEntries(
      (
        await q("select id, person_id, deleted_at, contact, consent from lead where id = any($1::uuid[])", [
          [erika.id, frank.id],
        ])
      ).map((x) => [x.id, x]),
    );
    assert.equal(rows[frank.id].deleted_at, null);
    assert.notEqual(rows[frank.id].person_id, rows[erika.id].person_id, "role addresses are no person key");
    assert.equal(rows[erika.id].contact.lastName, "Muster");
    assert.equal(rows[frank.id].consent, null, "Erika's consent is not Frank's");
    assert.equal(personKey("email", "sales@corp.test"), null, "the phone computes no key for it either");
  });
  // @relation(US-208-AC7, scope=range_end)

  test("same personal e-mail but incompatible names within 2 min: two conversations and a hint, never an attach", async () => {
    const d = new NoteDevice();
    const a = d.create(ws.eventId, {
      source: "badge",
      rawQr: "LC-NAME-1",
      contact: { firstName: "Anna", lastName: "Alt", email: "a.alt@family.test" },
      capturedAt: new Date(Date.now() - 60_000).toISOString(),
    });
    await d.send(h, jonas.token, [a]);
    const b = d.create(ws.eventId, {
      source: "card",
      contact: { firstName: "Bernd", lastName: "Alt", email: "a.alt@family.test" },
    });
    const r = await d.send(h, jonas.token, [b]);
    assert.equal(r.json.applied[0].attached_to, undefined);
    assert.equal(r.json.applied[0].possible_same_capture, a.id, "the app gets a hint and may offer to join them");
    assert.equal(
      (
        await q("select count(*)::int as n from lead where id = any($1::uuid[]) and deleted_at is null", [[a.id, b.id]])
      )[0].n,
      2,
    );
  });

  test("a clear same capture (same QR payload): consent is never copied, the first conversation is re-scored and re-queued to the CRM", async () => {
    const d = new NoteDevice();
    const first = d.create(ws.eventId, {
      source: "qr",
      rawQr: "BEGIN:VCARD QR-77",
      contact: { firstName: "Quinn", lastName: "Qr", email: "quinn@qr.test", company: "Qr AG" },
      completed: true,
      capturedAt: new Date(Date.now() - 30_000).toISOString(),
    });
    await d.send(h, jonas.token, [first]);
    // the first push ran (this test lead lacks the demo questionnaire's required answers, so it may end in error)
    await h.until(async () =>
      ["synced", "error", "review"].includes(
        (await q("select status from lead_sync where lead_id = $1", [first.id]))[0]?.status,
      ),
    );
    const before = (await q("select score, field_hlc from lead where id = $1", [first.id]))[0];
    const syncedAt = (await q("select updated_at from lead_sync where lead_id = $1", [first.id]))[0].updated_at as Date;
    const second = d.create(ws.eventId, {
      source: "card",
      rawQr: "BEGIN:VCARD QR-77",
      contact: { jobTitle: "Head of QR" },
      answers: { timeline: "< 3 months" },
    });
    second.patches.push({
      path: "consent",
      value: { marketingEmail: true, capturedAt: new Date().toISOString(), noticeVersion: "v1" },
      hlc: d.hlc.now(),
      base: null,
    });
    const r = await d.send(h, jonas.token, [second]);
    assert.equal(r.json.applied[0].attached_to, first.id, r.text);
    const after = (await q("select score, field_hlc, consent, contact from lead where id = $1", [first.id]))[0];
    assert.equal(after.consent, null, "consent belongs to the capture it was given in");
    assert.equal(after.contact.jobTitle, "Head of QR");
    assert.ok(
      after.field_hlc["contact.jobTitle"] && after.field_hlc["answers.timeline"],
      "complemented fields carry clocks",
    );
    assert.ok(after.score > (before.score ?? 0), `re-scored (${before.score} -> ${after.score})`);
    const st = (await q("select status, updated_at from lead_sync where lead_id = $1", [first.id]))[0];
    assert.ok(st.status === "pending" || +st.updated_at > +syncedAt, "the changed conversation goes to the CRM again");
  });

  test("two different people, one personal e-mail: the address stops being a key, both get their own person and a review suggestion", async () => {
    const d1 = new NoteDevice();
    const d2 = new NoteDevice();
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const x = d1.create(ws.e2, {
      contact: { firstName: "Xaver", lastName: "Xu", email: "shared.home@family.test" },
      capturedAt: at(300),
    });
    const y = d2.create(ws.e2, {
      contact: { firstName: "Yvonne", lastName: "Yang", email: "shared.home@family.test" },
      capturedAt: at(200),
    });
    const z = d2.create(ws.e2, {
      contact: { firstName: "Zoe", lastName: "Zed", email: "shared.home@family.test" },
      capturedAt: at(100),
    });
    await d1.send(h, jonas.token, [x]);
    await d2.send(h, mia.token, [y, z]);
    const persons = (await q("select person_id from lead where id = any($1::uuid[])", [[x.id, y.id, z.id]])).map(
      (r) => r.person_id,
    );
    assert.equal(new Set(persons).size, 3, "three people, three persons");
    const sug = await q("select lead_id, reason from person_suggestion where lead_id = $1", [y.id]);
    assert.deepEqual(
      sug.map((s) => s.reason),
      ["name_mismatch"],
    );
    assert.equal(
      (
        await q("select count(*)::int as n from person_key_block where key = $1", [
          personKey("email", "shared.home@family.test"),
        ])
      )[0].n,
      1,
    );
    assert.equal(
      (
        await q("select count(*)::int as n from person_key where key = $1", [
          personKey("email", "shared.home@family.test"),
        ])
      )[0].n,
      0,
      "the shared address identifies nobody any more",
    );
  });

  test("a merge is recorded and split again when the bridging conversation is corrected", async () => {
    const d = new NoteDevice();
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const carol = d.create(ws.e2, {
      source: "badge",
      rawQr: "X-SPLIT-1",
      contact: { firstName: "Carol" },
      capturedAt: at(400),
    });
    const cmail = d.create(ws.e2, {
      contact: { firstName: "Carol", lastName: "Cee", email: "carol.cee@x.test" },
      capturedAt: at(390),
    });
    await d.send(h, jonas.token, [carol, cmail]);
    // a scan with Carol's badge AND her e-mail bridges both persons (compatible names): one merge, recorded
    const bridge = d.create(ws.e2, {
      source: "badge",
      rawQr: "X-SPLIT-1",
      contact: { firstName: "Carol", email: "carol.cee@x.test" },
      capturedAt: at(380),
    });
    await d.send(h, jonas.token, [bridge]);
    const merged = (
      await q("select distinct person_id from lead where id = any($1::uuid[])", [[carol.id, cmail.id, bridge.id]])
    ).map((r) => r.person_id);
    assert.equal(merged.length, 1);
    const pm = await q("select bridging_lead, undone_at from person_merge where survivor = $1", [merged[0]]);
    assert.deepEqual(
      pm.map((r) => [r.bridging_lead, r.undone_at]),
      [[bridge.id, null]],
    );
    // the bridging scan was a handed-on badge: corrected to the real visitor -> the merge is undone
    await d.send(h, jonas.token, [
      d.edit(bridge.id, { rawQr: "D-REAL-9", "contact.firstName": "Dave", "contact.email": "dave@d.test" }),
    ]);
    const after = Object.fromEntries(
      (await q("select id, person_id from lead where id = any($1::uuid[])", [[carol.id, cmail.id, bridge.id]])).map(
        (r) => [r.id, r.person_id],
      ),
    );
    assert.notEqual(after[carol.id], after[cmail.id], "split: the badge person and the e-mail person are apart again");
    assert.notEqual(after[bridge.id], after[carol.id]);
    assert.ok(
      (await q("select undone_at from person_merge where bridging_lead = $1", [bridge.id]))[0].undone_at,
      "the merge is marked undone",
    );
    const dave = (await q("select emails, badge_ids from person where id = $1", [after[bridge.id]]))[0];
    assert.deepEqual(dave.emails, ["dave@d.test"]);
    assert.equal(
      (
        await q(
          "select count(*)::int as n from person p where not exists (select 1 from lead l where l.tenant_id = p.tenant_id and l.person_id = p.id)",
        )
      )[0].n,
      0,
      "no orphans",
    );
  });

  test("the person's name comes from one conversation, never mixed field by field", async () => {
    const d = new NoteDevice();
    const at = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const a = d.create(ws.e2, {
      contact: { firstName: "Max", lastName: "Mustermann", email: "max.m@mix.test" },
      capturedAt: at(50),
    });
    const b = d.create(ws.e2, { contact: { firstName: "M.", email: "max.m@mix.test" }, capturedAt: at(40) });
    await d.send(h, jonas.token, [a, b]);
    const p = (
      await q("select p.first_name, p.last_name from person p join lead l on l.person_id = p.id where l.id = $1", [
        a.id,
      ])
    )[0];
    assert.deepEqual([p.first_name, p.last_name], ["M.", null], "the newest named conversation's name, as a pair");
  });
});
