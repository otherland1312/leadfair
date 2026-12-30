// @relation(REQ-NF-046, scope=file)
// A PowerSync instance started from zero (new bucket storage, new
// replication slot) against the dev database, with the replication role exactly as the migrations
// leave it: SELECT on the sync projections only, nothing on lead/event. Proves the initial snapshot
// (rows written before the instance existed), incremental inserts and updates, tombstones and hard
// deletes, and that an event move and a tenant move take the row out of the device's bucket.
//   pnpm db:setup && pnpm sync:setup && pnpm test:powersync
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { decodeClaims } from "../helpers/sync-rules.ts";
import {
  eventually,
  freshPowerSync,
  powerSyncUnavailable,
  stream,
  type PowerSyncInstance,
} from "../helpers/powersync.ts";

const DEV_DB = process.env.LEADFAIR_DB ?? "leadfair";

let why: string | null = null;
let h: Harness;
let ps: PowerSyncInstance | undefined;
let admin: pg.Client;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let T1: Ws & { e2: string };
let T2: Ws;
let staff: string;
const pre: { own: string[]; tombstoned: string; mover: string; hard: string } = {
  own: [],
  tombstoned: "",
  mover: "",
  hard: "",
};

const tokenFor = async (t: string) => (await syncTokenFor(h, t)).json.token as string;
const leads = async (login: string) =>
  (await stream(ps!.url, await tokenFor(login))).get("leads") ?? new Map<string, Record<string, unknown>>();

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
  why = await powerSyncUnavailable();
  if (why) return;
  if (process.env.POWERSYNC_FRESH === "0") {
    why = "POWERSYNC_FRESH=0: this file needs its own instance";
    return;
  }
  h = await harness({ database: DEV_DB });
  admin = new pg.Client({ connectionString: withDatabase(requireEnv("DATABASE_ADMIN_URL"), DEV_DB) });
  await admin.connect();
  const tag = randomUUID().slice(0, 6);
  const t1 = await h.workspace(`PsFresh${tag}`);
  const e2 = await h.call("POST", "/api/events", {
    token: t1.ownerToken,
    body: { slug: `e2-${tag}`, name: "Hall 2", questionnaire: { id: "q2", title: "Q2", questions: [] } },
  });
  T1 = { ...t1, e2: e2.json.id };
  T2 = await h.workspace(`PsFreshOther${tag}`);
  const email = `ps-fresh-${tag}@live.test`;
  await h.call("POST", "/api/members", {
    token: T1.ownerToken,
    body: { email, role: "booth_staff", eventScopes: [T1.eventId] },
  });
  staff = await h.login(email, false);
  // everything below exists BEFORE the instance starts: it can only arrive through the snapshot
  const d = new TestDevice();
  const ms = [
    d.create(T1.eventId, { contact: { lastName: "Snap1" } }),
    d.create(T1.eventId, { contact: { lastName: "Snap2" } }),
    d.create(T1.eventId, { contact: { lastName: "SnapGone" } }),
  ];
  assert.equal((await d.send(h, staff, ms)).json.applied.length, 3);
  await d.send(h, staff, [d.edit(ms[2]!.id, { deletedAt: new Date().toISOString() })]);
  pre.tombstoned = ms[2]!.id;
  const sub = decodeClaims(await tokenFor(staff)).sub;
  pre.mover = await rawLead(T1.tenantId, T1.eventId, sub, "Mover");
  pre.hard = await rawLead(T1.tenantId, T1.eventId, sub, "HardDelete");
  pre.own.push(ms[0]!.id, ms[1]!.id, pre.mover, pre.hard);
  ps = await freshPowerSync(DEV_DB);
});
after(async () => {
  await ps?.stop();
  await admin?.end();
  await h?.stop();
});

// @relation(TST-073, REQ-NF-046, scope=range_start)
describe("fresh PowerSync instance from zero on the sync projections", () => {
  test("the PowerSync source role cannot connect to the main database; it reads the sync database (no widening for the snapshot)", async (t) => {
    if (why) return t.skip(why);
    // legacy = the source role of older installations (leadfair_sync); a fresh cluster has no such role
    const r = await admin.query(
      "select has_database_privilege('leadfair_ps_source', current_database(), 'connect') as main, coalesce((select has_database_privilege(oid, current_database(), 'connect') from pg_roles where rolname = 'leadfair_sync'), false) as legacy",
    );
    assert.deepEqual(r.rows[0], { main: false, legacy: false });
    assert.ok(ps!.fresh && ps!.slot, "own replication slot (in the sync database)");
    const slot = await admin.query("select database from pg_replication_slots where slot_name = $1", [ps!.slot]);
    assert.equal(slot.rows[0]?.database, `${DEV_DB}_sync`);
  });

  test("initial snapshot: the rows written before the instance existed, minus the tombstone", async (t) => {
    if (why) return t.skip(why);
    const got = await eventually(async () => {
      const r = await leads(staff);
      return r.size === pre.own.length ? r : false;
    }, 45_000);
    assert.deepEqual([...got.keys()].sort(), [...pre.own].sort());
    assert.ok(!got.has(pre.tombstoned));
    const r = await stream(ps!.url, await tokenFor(staff));
    assert.deepEqual([...r.get("events")!.keys()], [T1.eventId], "staff: event config of E1 only");
    assert.equal(got.get(pre.own[1]!)!.last_name, "Snap2");
    for (const row of got.values())
      for (const c of ["contact", "card_image", "trace_id", "captured_by_principal"]) assert.equal(c in row, false, c);
  });

  test("incremental: a new lead and an edit arrive", async (t) => {
    if (why) return t.skip(why);
    const d = new TestDevice();
    const m = d.create(T1.eventId, { contact: { lastName: "Live1", company: "Inc AG" } });
    await d.send(h, staff, [m]);
    await eventually(async () => (await leads(staff)).get(m.id)?.company === "Inc AG");
    await d.send(h, staff, [d.edit(m.id, { "contact.company": "Inc GmbH" })]);
    await eventually(async () => (await leads(staff)).get(m.id)?.company === "Inc GmbH");
    pre.own.push(m.id);
  });

  test("deletes: a tombstone and a hard delete remove the lead", async (t) => {
    if (why) return t.skip(why);
    const d = new TestDevice();
    await d.send(h, staff, [d.edit(pre.own[0]!, { deletedAt: new Date().toISOString() })]);
    await admin.query("delete from lead where id = $1", [pre.hard]);
    const r = await eventually(async () => {
      const x = await leads(staff);
      return !x.has(pre.own[0]!) && !x.has(pre.hard) ? x : false;
    });
    assert.ok(r.has(pre.own[1]!), "the other leads stay");
  });

  test("event move: the lead leaves the staff bucket (E1 only) and stays with the manager", async (t) => {
    if (why) return t.skip(why);
    assert.ok((await leads(staff)).has(pre.mover));
    await admin.query("update lead set event_id = $2 where id = $1", [pre.mover, T1.e2]);
    await eventually(async () => !(await leads(staff)).has(pre.mover));
    const mgr = await eventually(async () => {
      const x = await leads(T1.ownerToken);
      return x.get(pre.mover)?.event_id === T1.e2 ? x : false;
    });
    assert.ok(mgr.has(pre.mover));
  });

  test("tenant move: the lead leaves every tenant-1 bucket and arrives in tenant 2", async (t) => {
    if (why) return t.skip(why);
    // consent rows are keyed (tenant_id, lead_id) without ON UPDATE CASCADE; a tenant move is no app operation
    await admin.query("delete from consent_history where lead_id = $1", [pre.mover]);
    await admin.query("delete from consent_record where lead_id = $1", [pre.mover]);
    await admin.query("update lead set tenant_id = $2, event_id = $3 where id = $1", [
      pre.mover,
      T2.tenantId,
      T2.eventId,
    ]);
    await eventually(async () => !(await leads(T1.ownerToken)).has(pre.mover));
    const other = await eventually(async () => {
      const x = await leads(T2.ownerToken);
      return x.has(pre.mover) ? x : false;
    });
    assert.equal(other.get(pre.mover)!.tenant_id, T2.tenantId);
    for (const row of other.values()) assert.equal(row.tenant_id, T2.tenantId);
  });
});
// @relation(TST-073, REQ-NF-046, scope=range_end)
