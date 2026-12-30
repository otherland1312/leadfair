// @relation(REQ-NF-046, scope=file)
// The sync projections sync.lead_v / sync.event_v that PowerSync
// reads instead of lead / event (migration 0600). The triggers keep them equal to the mapping of
// the base rows (sync.lead_v_of / sync.event_v_of) through every write path: sync uploads, web
// PUT, server pipeline (CRM status, score), tombstones, hard deletes, event and tenant moves.
// sync.rebuild() (the migration's backfill) repairs a projection that drifted.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";
import { harness, TEST_DB, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { decodeClaims, syncedRows } from "../helpers/sync-rules.ts";

let h: Harness;
let admin: pg.Client; // superuser: sees every tenant's base rows (FORCE RLS binds everyone else)
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let T1: Ws & { e2: string };
let T2: Ws;

/** Rows where the projection differs from the mapping of the live (non-tombstoned) base rows. */
async function drift(): Promise<{ lead: number; event: number }> {
  const q = (base: string, v: string, of: string) => `
    select count(*)::int as n from (select p.* from public.${base} b, sync.${of}(b) p where b.deleted_at is null) want
    full join sync.${v} have on have.tenant_id = want.tenant_id and have.id = want.id
    where have is distinct from want`;
  const lead = (await admin.query(q("lead", "lead_v", "lead_v_of"))).rows[0].n;
  const event = (await admin.query(q("event", "event_v", "event_v_of"))).rows[0].n;
  return { lead, event };
}
const projected = async (id: string) => (await admin.query("select * from sync.lead_v where id = $1", [id])).rows;

/** A lead written directly in SQL (no lead_sync / badge rows), so it can be moved between tenants. */
async function rawLead(tenantId: string, eventId: string, principal: string, lastName: string): Promise<string> {
  const id = randomUUID();
  await admin.query(
    `insert into lead (tenant_id, id, event_id, source, contact, captured_by, captured_by_principal, captured_at, trace_id, content_hash)
     values ($1, $2, $3, 'manual', jsonb_build_object('lastName', $5::text), 'booth', $4, now(), 'trace', 'hash')`,
    [tenantId, id, eventId, principal, lastName],
  );
  return id;
}

before(async () => {
  h = await harness();
  const t1 = await h.workspace("Proj");
  const e2 = await h.call("POST", "/api/events", {
    token: t1.ownerToken,
    body: { slug: "hall-b", name: "Hall B", questionnaire: { id: "qb", title: "QB", questions: [] } },
  });
  assert.equal(e2.status, 201, e2.text);
  T1 = { ...t1, e2: e2.json.id };
  T2 = await h.workspace("ProjOther");
  admin = new pg.Client({ connectionString: withDatabase(requireEnv("DATABASE_ADMIN_URL"), TEST_DB) });
  await admin.connect();
});
after(async () => {
  await admin?.end();
  await h?.stop();
});

// @relation(REQ-NF-046, scope=range_start)
describe("sync projection follows the base tables", () => {
  test("events: created, renamed and soft-deleted events are mirrored with the questionnaire", async () => {
    const e = (await admin.query("select * from sync.event_v where id = $1", [T1.e2])).rows[0];
    assert.equal(e.name, "Hall B");
    assert.equal(e.questionnaire.id, "qb", "questionnaire_def travels as `questionnaire`");
    assert.equal("deleted_at" in e || "version" in e || "created_at" in e, false, "internals are not projected");
    await admin.query("update event set name = 'Hall B2' where tenant_id = $1 and id = $2", [T1.tenantId, T1.e2]);
    assert.equal((await admin.query("select name from sync.event_v where id = $1", [T1.e2])).rows[0].name, "Hall B2");
    const tmp = await h.call("POST", "/api/events", {
      token: T1.ownerToken,
      body: { slug: "gone", name: "Gone", questionnaire: { id: "qg", title: "QG", questions: [] } },
    });
    await admin.query("update event set deleted_at = now() where tenant_id = $1 and id = $2", [
      T1.tenantId,
      tmp.json.id,
    ]);
    assert.equal(
      (await admin.query("select 1 from sync.event_v where id = $1", [tmp.json.id])).rowCount,
      0,
      "soft-deleted event leaves the projection",
    );
    assert.deepEqual(await drift(), { lead: 0, event: 0 });
  });

  test("leads: sync upload, edit, server pipeline (CRM status, score) and web PUT update the projection", async () => {
    const d = new TestDevice();
    const m = d.create(T1.eventId, {
      contact: { firstName: "Pro", lastName: "Jection", company: "View AG", email: "p@view.test" },
      answers: { interest: ["Drives"], followup: "Offer" },
      completed: true,
    });
    assert.equal((await d.send(h, T1.deviceKey, [m])).json.applied.length, 1);
    let row = (await projected(m.id))[0];
    assert.equal(row.last_name, "Jection");
    assert.equal(row.company, "View AG");
    assert.equal(
      "contact" in row || "card_image" in row || "trace_id" in row,
      false,
      "only the flattened, device-visible fields",
    );
    await d.send(h, T1.deviceKey, [d.edit(m.id, { "contact.company": "View GmbH", notes: "booth 4" })]);
    row = (await projected(m.id))[0];
    assert.deepEqual([row.company, row.notes], ["View GmbH", "booth 4"]);
    assert.ok(row.field_hlc["contact.company"], "field clocks travel");
    row = await h.until(async () => {
      const r = (await projected(m.id))[0];
      return r?.crm_status === "synced" ? r : null;
    });
    assert.ok(row.score > 0, "server score reaches the projection");
    const web = h.lead(T1.eventId, { contact: { lastName: "Web" } });
    assert.equal((await h.call("PUT", `/api/leads/${web.id}`, { token: T1.deviceKey, body: web })).status, 200);
    assert.equal((await projected(web.id))[0].last_name, "Web");
    assert.deepEqual(await drift(), { lead: 0, event: 0 });
  });

  test("tombstone and hard delete remove the lead from the projection", async () => {
    const d = new TestDevice();
    const m = d.create(T1.eventId, { contact: { lastName: "Tomb" } });
    await d.send(h, T1.deviceKey, [m]);
    assert.equal((await projected(m.id)).length, 1);
    await d.send(h, T1.deviceKey, [d.edit(m.id, { deletedAt: new Date().toISOString() })]);
    assert.equal((await projected(m.id)).length, 0, "tombstoned");
    const raw = await rawLead(T1.tenantId, T1.eventId, "apikey:x", "Hard");
    assert.equal((await projected(raw)).length, 1);
    await admin.query("delete from lead where id = $1", [raw]);
    assert.equal((await projected(raw)).length, 0, "hard-deleted");
  });

  // @relation(TST-073, scope=range_start)
  test("event move and tenant move change the buckets the sync rules compute (on the projection)", async () => {
    const email = `proj-staff-${randomUUID().slice(0, 6)}@proj.test`;
    await h.call("POST", "/api/members", {
      token: T1.ownerToken,
      body: { email, role: "booth_staff", eventScopes: [T1.eventId] },
    });
    const staff = await h.login(email, false);
    const claims = async (t: string) => decodeClaims((await syncTokenFor(h, t)).json.token);
    const sc = await claims(staff);
    const moved = await rawLead(T1.tenantId, T1.eventId, sc.sub, "Mover");
    const rows = async (t: string) => (await syncedRows(admin, await claims(t))).get("leads") ?? new Map();
    assert.ok((await rows(staff)).has(moved), "staff sees the own lead in E1");
    await admin.query("update lead set event_id = $2 where id = $1", [moved, T1.e2]);
    assert.equal((await projected(moved))[0].event_id, T1.e2);
    assert.ok(!(await rows(staff)).has(moved), "moved to E2 (not in the staff scope): gone from the staff bucket");
    assert.ok((await rows(T1.ownerToken)).has(moved), "the manager of E2 still has it");
    // migration 0400 writes a consent_record per lead, keyed (tenant_id, lead_id) without ON UPDATE CASCADE:
    // a tenant move is no app operation, so this synthetic move drops the lead's consent rows first
    await admin.query("delete from consent_history where lead_id = $1", [moved]);
    await admin.query("delete from consent_record where lead_id = $1", [moved]);
    await admin.query("update lead set tenant_id = $2, event_id = $3 where id = $1", [moved, T2.tenantId, T2.eventId]);
    const p = await projected(moved);
    assert.deepEqual(
      p.map((r) => r.tenant_id),
      [T2.tenantId],
      "exactly one projection row, in the new tenant",
    );
    assert.ok(!(await rows(T1.ownerToken)).has(moved), "gone from every tenant-1 bucket");
    assert.ok((await rows(T2.ownerToken)).has(moved), "in the tenant-2 manager bucket");
    assert.deepEqual(await drift(), { lead: 0, event: 0 });
  });
  // @relation(TST-073, scope=range_end)

  test("an unchanged write does not rewrite the projection row (no WAL churn for internal columns)", async () => {
    const raw = await rawLead(T1.tenantId, T1.eventId, "apikey:y", "Quiet");
    const xmin = async () =>
      (await admin.query("select xmin::text from sync.lead_v where id = $1", [raw])).rows[0].xmin;
    const before = await xmin();
    await admin.query("update lead set content_hash = 'other', version = version + 1 where id = $1", [raw]);
    assert.equal(await xmin(), before);
  });

  test("sync.rebuild() (the migration backfill) repairs a drifted projection; runtime roles cannot call it", async () => {
    const raw = await rawLead(T1.tenantId, T1.eventId, "apikey:z", "Drift");
    await admin.query("set session_replication_role = replica"); // what a trigger-less restore does
    await admin.query("update lead set notes = 'changed without trigger' where id = $1", [raw]);
    await admin.query("delete from sync.event_v where id = $1", [T1.e2]);
    await admin.query("set session_replication_role = origin");
    assert.notDeepEqual(await drift(), { lead: 0, event: 0 });
    await h.owner.query("select sync.rebuild()");
    assert.deepEqual(await drift(), { lead: 0, event: 0 });
    assert.equal((await projected(raw))[0].notes, "changed without trigger");
    const forced = (
      await admin.query(
        "select relforcerowsecurity from pg_class where oid in ('public.lead'::regclass, 'public.event'::regclass)",
      )
    ).rows;
    assert.deepEqual(
      forced.map((r) => r.relforcerowsecurity),
      [true, true],
      "FORCE RLS restored after the rebuild",
    );
    await assert.rejects(h.db.pool.query("select sync.rebuild()"), /permission denied/);
  });
});
// @relation(REQ-NF-046, scope=range_end)
