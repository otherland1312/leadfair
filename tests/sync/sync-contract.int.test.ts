// Frozen sync contract (docs/sync-contract.md): the new projections sync.team_conversation_v,
// sync.note_entry_v and sync.consent_text_v equal the mapping of their live base rows through every
// write path (sync upload, web PUT, note append / edit / delete, discard, tombstone, event move, hard
// delete, notice publish), the sync database follows, and sync.rebuild() repairs a drifted projection.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";
import { harness, TEST_DB, type Harness } from "../helpers/harness.ts";
import { member, NoteDevice, openContractSource, type ContractSource } from "./sync-helpers.ts";

let h: Harness;
let admin: pg.Client;
let src: ContractSource;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws & { e2: string };

/** Rows where a projection differs from the mapping of the live base rows (0 = consistent). */
async function drift() {
  const team = `select count(*)::int as n from (select p.* from public.lead b, sync.team_conversation_v_of(b) p where sync.team_visible(b)) want
                full join sync.team_conversation_v have on have.tenant_id = want.tenant_id and have.id = want.id where have is distinct from want`;
  const notes = `select count(*)::int as n from (select p.* from public.note_entry n join public.lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id,
                   sync.note_entry_v_of(n, l) p where n.deleted_at is null and sync.note_live(l)) want
                 full join sync.note_entry_v have on have.tenant_id = want.tenant_id and have.id = want.id where have is distinct from want`;
  const texts = `select count(*)::int as n from (select p.* from public.consent_notice c, sync.consent_text_v_of(c) p) want
                 full join sync.consent_text_v have on have.tenant_id = want.tenant_id and have.id = want.id where have is distinct from want`;
  const lead = `select count(*)::int as n from (select p.* from public.lead b, sync.lead_v_of(b) p where b.deleted_at is null) want
                full join sync.lead_v have on have.tenant_id = want.tenant_id and have.id = want.id where have is distinct from want`;
  const one = async (sql: string) => (await admin.query(sql)).rows[0].n as number;
  return { lead: await one(lead), team: await one(team), notes: await one(notes), texts: await one(texts) };
}
const zero = { lead: 0, team: 0, notes: 0, texts: 0 };

before(async () => {
  h = await harness();
  admin = new pg.Client({ connectionString: withDatabase(requireEnv("DATABASE_ADMIN_URL"), TEST_DB) });
  await admin.connect();
  src = await openContractSource();
  const w = await h.workspace("Contract");
  const e2 = await h.call("POST", "/api/events", {
    token: w.ownerToken,
    body: { slug: "hall-c", name: "Hall C", questionnaire: { id: "qc", title: "QC", questions: [] } },
  });
  ws = { ...w, e2: e2.json.id };
});
after(async () => {
  await src?.end();
  await admin?.end();
  await h?.stop();
});

describe("the contract projections follow the base tables", () => {
  test("every write path keeps team view, note log and consent texts equal to their mapping, in both databases", async () => {
    const staff = await member(h, ws.ownerToken, "booth_staff", [ws.eventId, ws.e2], "proj");
    const d = new NoteDevice();
    const a = d.create(ws.eventId, { contact: { firstName: "Pia", lastName: "Proj", company: "Proj AG" } });
    const b = d.create(ws.eventId, { contact: { lastName: "Second" } });
    const na = d.note(a.id, "first");
    const nb = d.note(b.id, "on b");
    assert.equal((await d.send(h, staff.token, [a, b, na, nb])).json.applied.length, 4);
    const web = h.lead(ws.eventId, { notes: "web note" });
    assert.equal((await h.call("PUT", `/api/leads/${web.id}`, { token: ws.deviceKey, body: web })).status, 200);
    assert.deepEqual(await drift(), zero, "after creates");
    await d.send(h, staff.token, [
      d.noteEdit(na.id, "first, edited"),
      d.edit(a.id, { "contact.company": "Proj GmbH" }),
    ]);
    assert.equal(
      (await admin.query("select body from sync.note_entry_v where id = $1", [na.id])).rows[0].body,
      "first, edited",
    );
    assert.equal(
      (await admin.query("select company from sync.team_conversation_v where id = $1", [a.id])).rows[0].company,
      "Proj GmbH",
    );
    await d.send(h, staff.token, [d.noteDelete(nb.id)]);
    assert.equal(
      (await admin.query("select count(*)::int as n from sync.note_entry_v where id = $1", [nb.id])).rows[0].n,
      0,
      "a deleted entry leaves",
    );
    // discard -> out of the team view, its notes stay for the owner; back to draft -> team again
    await d.send(h, staff.token, [d.edit(a.id, { status: "discarded" })]);
    assert.deepEqual(
      (await admin.query("select audience from sync.note_entry_v where lead_id = $1", [a.id])).rows.map(
        (r) => r.audience,
      ),
      ["owner"],
    );
    await d.send(h, staff.token, [d.edit(a.id, { status: "draft" })]);
    assert.deepEqual(
      (await admin.query("select audience from sync.note_entry_v where lead_id = $1", [a.id])).rows.map(
        (r) => r.audience,
      ),
      ["team"],
      "notes go back to the team with the conversation",
    );
    // event move (admin), tombstone, hard delete
    await admin.query("update lead set event_id = $2 where id = $1", [a.id, ws.e2]);
    assert.equal(
      (await admin.query("select event_id from sync.note_entry_v where lead_id = $1", [a.id])).rows[0].event_id,
      ws.e2,
      "notes follow the event move (team_notes bucket key)",
    );
    await d.send(h, staff.token, [d.edit(b.id, { deletedAt: new Date().toISOString() })]);
    // hard delete: a lead without pipeline rows, with a note
    const raw = (
      await admin.query(
        `insert into lead (tenant_id, id, event_id, source, contact, captured_by, captured_by_principal, captured_at, trace_id, content_hash)
       values ($1, gen_random_uuid(), $2, 'manual', '{"lastName": "Raw"}', 'booth', $3, now(), 'trace', 'hash') returning id`,
        [ws.tenantId, ws.eventId, staff.ref],
      )
    ).rows[0].id as string;
    await d.send(h, staff.token, [d.note(raw, "on raw")]);
    assert.equal(
      (await admin.query("select count(*)::int as n from sync.note_entry_v where lead_id = $1", [raw])).rows[0].n,
      1,
    );
    await admin.query("delete from lead where id = $1", [raw]);
    assert.equal(
      (await admin.query("select count(*)::int as n from sync.note_entry_v where lead_id = $1", [raw])).rows[0].n,
      0,
      "entries leave with a hard-deleted conversation",
    );
    const pub = await h.call("POST", "/api/consent-notices", {
      token: ws.ownerToken,
      body: { purpose: "capture_notice", language: "en", version: "c1", body: "We store your card to follow up." },
    });
    assert.equal(pub.status, 201, pub.text);
    assert.deepEqual(await drift(), zero, "after edits, discard, moves, deletes, publish");
    await src.caughtUp();
  });

  test("sync.rebuild() repairs drifted contract projections (restore without triggers)", async () => {
    await admin.query("delete from sync.team_conversation_v where tenant_id = $1", [ws.tenantId]);
    await admin.query("update sync.note_entry_v set body = 'tampered' where tenant_id = $1", [ws.tenantId]);
    await admin.query("delete from sync.consent_text_v where tenant_id = $1", [ws.tenantId]);
    assert.notDeepEqual(await drift(), zero);
    await h.owner.query("select sync.rebuild()");
    assert.deepEqual(await drift(), zero);
    await src.caughtUp();
  });
});
