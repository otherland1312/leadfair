// @relation(REQ-F-102, TST-047, scope=file)
// SPEC-24: erasure reaches persons, conversations and note entries, in the
// main database and in <db>_sync. Erasing one of a person's two conversations keeps the person but
// recomputes it from the remaining one (no value of the erased conversation survives); erasing the last
// one removes the person and its keys. The Art. 15 export lists persons and note entries.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { personKey } from "@leadfair/sync-core";
import { harness, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice, openContractSource, type ContractSource } from "./sync-helpers.ts";

let h: Harness;
let src: ContractSource;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws;
const tag = randomUUID().slice(0, 6);
const subject = { firstName: "Erin", lastName: `Erasable${tag}`, email: `erin.${tag}@erase.test` };
const second = { email: `erin.work.${tag}@erase.test`, phone: `+49 151 ${tag.replace(/\D/g, "7").padEnd(6, "7")}` };
const ids = { a: "", b: "", noteA: "", noteB: "" };
const verification = { method: "email_reply", reference: "reply from the subject" };

const mainHits = async (needle: string) => {
  const hits: string[] = [];
  for (const t of ["person", "person_key", "note_entry", "lead"]) {
    const r = await h.db.read(ws.tenantId, (q) =>
      q.query(`select count(*)::int as n from ${t} x where row_to_json(x)::text ilike $1`, [`%${needle}%`]),
    );
    if (r.rows[0].n) hits.push(t);
  }
  for (const t of ["sync.lead_v", "sync.team_conversation_v", "sync.note_entry_v"]) {
    const r = await h.owner.query(
      `select count(*)::int as n from ${t} x where tenant_id = $1 and row_to_json(x)::text ilike $2`,
      [ws.tenantId, `%${needle}%`],
    );
    if (r.rows[0].n) hits.push(t);
    if (src.mode === "sync-db") {
      const s = await src.query(
        `select count(*)::int as n from ${t} x where tenant_id = $1 and row_to_json(x)::text ilike $2`,
        [ws.tenantId, `%${needle}%`],
      );
      if (s.rows[0].n) hits.push(`<db>_sync ${t}`);
    }
  }
  return hits;
};

before(async () => {
  h = await harness();
  src = await openContractSource();
  ws = await h.workspace("EraseWp1");
  const staff = await member(h, ws.ownerToken, "booth_staff", [ws.eventId], "staff");
  const d = new NoteDevice();
  const a = d.create(ws.eventId, {
    contact: { ...subject, company: `Erasefirm${tag}` },
    capturedAt: new Date(Date.now() - 3600_000).toISOString(),
  });
  const b = d.create(ws.eventId, {
    contact: { firstName: subject.firstName, lastName: subject.lastName, email: subject.email, mobile: second.phone },
    capturedAt: new Date(Date.now() - 1800_000).toISOString(),
  });
  b.patches.push({ path: "contact.website", value: second.email.replace("@", ".at."), hlc: d.hlc.now(), base: null });
  const nA = d.note(a.id, `secret-a-${tag}`);
  const nB = d.note(b.id, `secret-b-${tag}`);
  const r = await d.send(h, staff.token, [a, b, nA, nB]);
  assert.equal(r.json.applied.length, 4, r.text);
  Object.assign(ids, { a: a.id, b: b.id, noteA: nA.id, noteB: nB.id });
});
after(async () => {
  await src?.end();
  await h?.stop();
});

// @relation(TST-047, REQ-F-102, scope=range_start)
describe("erasure: persons, conversations, note entries, both databases", () => {
  test("before: the subject is in person, person_key, note_entry and the three projections (both databases)", async () => {
    const hits = await mainHits(`secret-a-${tag}`);
    for (const t of ["note_entry", "sync.note_entry_v"]) assert.ok(hits.includes(t), `${t}: ${hits}`);
    if (src.mode === "sync-db") assert.ok(hits.includes("<db>_sync sync.note_entry_v"));
    const name = await mainHits(subject.lastName);
    for (const t of ["person", "lead", "sync.lead_v", "sync.team_conversation_v"])
      assert.ok(name.includes(t), `${t}: ${name}`);
    const person = (await h.db.read(ws.tenantId, (q) => q.query("select person_id from lead where id = $1", [ids.a])))
      .rows[0].person_id;
    assert.ok(person);
    assert.equal(
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select count(distinct person_id)::int as n from lead where id = any($1::uuid[])", [[ids.a, ids.b]]),
        )
      ).rows[0].n,
      1,
    );
  });

  test("Art. 15 export lists the person and the note entries", async () => {
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", leadIds: [ids.a, ids.b], subject: { email: subject.email }, verification },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.persons.length, 1);
    assert.deepEqual([...r.json.persons[0].conversations].sort(), [ids.a, ids.b].sort());
    assert.deepEqual(Object.keys(r.json.persons[0]).sort(), ["conversations", "id"], "no aggregated person values");
    assert.deepEqual(r.json.noteEntries.map((n: any) => n.body).sort(), [`secret-a-${tag}`, `secret-b-${tag}`]);
  });

  test("the Art. 15 export of ONE conversation never carries values of the person's other conversations", async () => {
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", leadIds: [ids.a], subject: { email: subject.email }, verification },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(
      r.json.persons.map((p: any) => p.conversations),
      [[ids.a]],
    );
    assert.ok(!r.text.includes(second.phone), "b's mobile is not in a's export");
    assert.ok(!r.text.includes(`secret-b-${tag}`), "nor b's note");
  });

  test("erasing one conversation: its notes go everywhere; the person stays, recomputed from the other conversation only", async () => {
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "erasure", leadIds: [ids.b], confirm: "ERASE", subject: { email: subject.email }, verification },
    });
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(await mainHits(`secret-b-${tag}`), [], "b's note entry is gone in both databases");
    assert.deepEqual(await mainHits(second.phone), [], "b's phone is not kept on the person");
    assert.ok((await mainHits(`secret-a-${tag}`)).includes("note_entry"), "a's note stays");
    const p = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select p.phones, p.emails from person p join lead l on l.person_id = p.id where l.id = $1", [ids.a]),
      )
    ).rows[0];
    assert.deepEqual(p.phones, []);
    assert.deepEqual(p.emails, [subject.email]);
    const b = (await h.db.read(ws.tenantId, (q) => q.query("select person_id from lead where id = $1", [ids.b])))
      .rows[0];
    assert.equal(b.person_id, null, "the erased conversation is unlinked");
  });

  test("erasing the last conversation removes the person, its keys and every projection row (both databases)", async () => {
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "erasure", leadIds: [ids.a], confirm: "ERASE", subject: { email: subject.email }, verification },
    });
    assert.equal(r.status, 200, r.text);
    for (const needle of [subject.lastName, subject.email, `secret-a-${tag}`, `Erasefirm${tag}`])
      assert.deepEqual(await mainHits(needle), [], `${needle} remains`);
    const keys = await h.db.read(ws.tenantId, (q) =>
      q.query("select count(*)::int as n from person_key where key = $1", [personKey("email", subject.email)]),
    );
    assert.equal(keys.rows[0].n, 0);
    assert.equal((await h.db.read(ws.tenantId, (q) => q.query("select count(*)::int as n from person"))).rows[0].n, 0);
    for (const id of [ids.noteA, ids.noteB]) {
      assert.equal(
        (await h.owner.query("select count(*)::int as n from sync.note_entry_v where id = $1", [id])).rows[0].n,
        0,
      );
      assert.equal(
        (await src.query("select count(*)::int as n from sync.note_entry_v where id = $1", [id])).rows[0].n,
        0,
      );
    }
    // a late note upload for the erased conversation is refused
    const d = new NoteDevice();
    const late = await d.send(h, ws.deviceKey, [d.note(ids.a, "late")]);
    assert.deepEqual(
      late.json.rejected.map((x: any) => x.code),
      ["erased"],
    );
  });
});
// @relation(TST-047, REQ-F-102, scope=range_end)
