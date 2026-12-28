// Person/conversation backfill of existing leads (migrations 0700, 0701; docs/sync-contract.md "Backfill"): every live
// lead gets one person (dedupe on e-mail / badge id) and stays one conversation; every lead with
// notes gets one legacy note entry. Deterministic (same ids on a re-run), idempotent (a second run changes
// nothing), reversible (revert -> the pre-backfill state; run again -> identical result).
// Pre-backfill rows are made with session_replication_role = replica (no triggers), as a restored older database.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";
import { harness, TEST_DB, type Harness } from "../helpers/harness.ts";

let h: Harness;
let admin: pg.Client;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let A: Ws;
let B: Ws;
const leads: string[] = [];

/** A lead as the schema before persons stored it: no person, no legacy entry (triggers off). */
async function oldLead(
  ws: Ws,
  o: { email?: string; badge?: string; notes?: string; minutesAgo: number; deleted?: boolean },
) {
  const id = randomUUID();
  await admin.query("set session_replication_role = replica");
  await admin.query(
    `insert into lead (tenant_id, id, event_id, source, contact, raw_qr, notes, captured_by, captured_by_principal, captured_at, trace_id, content_hash, deleted_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'booth', 'apikey:00000000-0000-4000-8000-000000000001', now() - $8 * interval '1 minute', 'trace', 'hash', $9)`,
    [
      ws.tenantId,
      id,
      ws.eventId,
      o.badge ? "badge" : "manual",
      o.email ? { lastName: "Old", email: o.email } : { lastName: "Old" },
      o.badge ?? null,
      o.notes ?? null,
      o.minutesAgo,
      o.deleted ? new Date() : null,
    ],
  );
  await admin.query("set session_replication_role = origin");
  leads.push(id);
  return id;
}

const state = async () => ({
  links: (await admin.query("select id, person_id from lead where id = any($1::uuid[]) order by id", [leads])).rows,
  persons: (
    await admin.query(
      "select id, emails, badge_ids, origin from person where id in (select person_id from lead where id = any($1::uuid[])) order by id",
      [leads],
    )
  ).rows,
  keys: (
    await admin.query(
      "select key, kind, person_id from person_key where person_id in (select person_id from lead where id = any($1::uuid[])) order by key",
      [leads],
    )
  ).rows,
  notes: (
    await admin.query(
      "select id, lead_id, body, hlc, origin from note_entry where lead_id = any($1::uuid[]) order by id",
      [leads],
    )
  ).rows,
});
const run = async (fn: string) => (await h.owner.query(`select ${fn}() as n`)).rows[0].n as number;

before(async () => {
  h = await harness({ worker: false });
  admin = new pg.Client({ connectionString: withDatabase(requireEnv("DATABASE_ADMIN_URL"), TEST_DB) });
  await admin.connect();
  A = await h.workspace("BackfillA");
  B = await h.workspace("BackfillB");
  await oldLead(A, { email: "anna@old.test", notes: "anna first", minutesAgo: 90 });
  await oldLead(A, { email: " ANNA@old.test", minutesAgo: 80 });
  await oldLead(A, { badge: "B-17", minutesAgo: 70 });
  await oldLead(A, { badge: "B-17", email: "badge17@old.test", notes: "  badge note ", minutesAgo: 60 });
  await oldLead(A, { minutesAgo: 50 }); // no key: its own person
  await oldLead(A, { email: "gone@old.test", notes: "deleted", minutesAgo: 40, deleted: true });
  await oldLead(B, { email: "anna@old.test", minutesAgo: 30 }); // other tenant: other person
});
after(async () => {
  await admin?.end();
  await h?.stop();
});

describe("person backfill 0700 + 0701", () => {
  test("before: the old rows have no person and no note entry", async () => {
    const s = await state();
    assert.ok(s.links.every((l) => l.person_id === null));
    assert.equal(s.notes.length, 0);
  });

  test("one person per dedupe group, one conversation per lead, one legacy entry per lead with notes", async () => {
    await run("_lc_backfill_0700");
    await run("_lc_backfill_0701");
    const s = await state();
    const by = new Map(s.links.map((l) => [l.id, l.person_id]));
    const [anna1, anna2, badge1, badge2, nokey, gone, otherTenant] = leads;
    assert.equal(by.get(anna1), by.get(anna2), "e-mail dedupe (case, whitespace)");
    assert.equal(by.get(badge1), by.get(badge2), "badge id dedupe");
    assert.notEqual(by.get(anna1), by.get(badge1));
    assert.ok(by.get(nokey) && by.get(nokey) !== by.get(anna1));
    assert.equal(by.get(gone), null, "tombstoned leads get no person");
    assert.ok(by.get(otherTenant) && by.get(otherTenant) !== by.get(anna1), "persons are per workspace");
    assert.equal(s.persons.length, 4);
    assert.ok(s.persons.every((p) => p.origin === "backfill_0700"));
    const badgePerson = s.persons.find((p) => p.id === by.get(badge1))!;
    assert.deepEqual(badgePerson.badge_ids, [`${A.eventId}:B-17`]);
    assert.deepEqual(badgePerson.emails, ["badge17@old.test"]);
    assert.equal(
      (await admin.query("select count(*)::int as n from lead where id = any($1::uuid[])", [leads])).rows[0].n,
      7,
      "no lead created or merged",
    );
    assert.deepEqual(
      s.notes.map((n) => [n.lead_id, n.body, n.origin]).sort(),
      [
        [anna1, "anna first", "legacy"],
        [badge2, "badge note", "legacy"],
        [gone, "deleted", "legacy"],
      ].sort(),
    );
  });

  test("idempotent: a second run changes nothing", async () => {
    const before = await state();
    assert.equal(await run("_lc_backfill_0700"), 0);
    assert.equal(await run("_lc_backfill_0701"), 0);
    assert.deepEqual(await state(), before);
  });

  test("reversible and deterministic: revert restores the old state, a re-run gives the same ids", async () => {
    const first = await state();
    await run("_lc_backfill_0701_revert");
    await run("_lc_backfill_0700_revert");
    const reverted = await state();
    assert.ok(
      reverted.links.every((l) => l.person_id === null),
      "every lead unlinked",
    );
    assert.equal(
      reverted.persons.length + reverted.keys.length + reverted.notes.length,
      0,
      "backfilled persons, keys, entries gone",
    );
    assert.equal(
      (
        await admin.query("select count(*)::int as n from lead where id = any($1::uuid[]) and notes is not null", [
          leads,
        ])
      ).rows[0].n,
      3,
      "lead.notes untouched",
    );
    await run("_lc_backfill_0700");
    await run("_lc_backfill_0701");
    assert.deepEqual(await state(), first);
  });

  test("the projections follow: backfilled persons reach sync.lead_v / team view", async () => {
    const r = await admin.query(
      "select count(*)::int as n from sync.team_conversation_v where id = any($1::uuid[]) and person_id is not null",
      [leads],
    );
    assert.equal(r.rows[0].n, 6);
  });

  test(
    "20,000 distinct visitors: the backfill and a bulk insert finish without one lock per key (bounded locks, default settings suffice)",
    { timeout: 600_000 },
    async () => {
      const C = await h.workspace("BackfillBulk");
      const t0 = Date.now();
      const lap = (what: string) => console.log(JSON.stringify({ bulkPhase: what, ms: Date.now() - t0 }));
      const N = Number(process.env.BACKFILL_BULK_N ?? 20_000);
      await admin.query("set session_replication_role = replica");
      await admin.query(
        `insert into lead (tenant_id, id, event_id, source, contact, raw_qr, captured_by, captured_by_principal, captured_at, trace_id, content_hash)
       select $1, gen_random_uuid(), $2, case when g % 2 = 0 then 'badge' else 'manual' end,
              jsonb_build_object('lastName', 'Bulk' || g, 'email', 'bulk' || g || '@many.test'), case when g % 2 = 0 then 'B-' || g end,
              'booth', 'apikey:00000000-0000-4000-8000-000000000002', now() - g * interval '1 second', 'trace', 'hash'
       from generate_series(1, $3) g`,
        [C.tenantId, C.eventId, N],
      );
      await admin.query("set session_replication_role = origin");
      // a bulk load into a fresh table: give the planner statistics, as a production table has them
      await admin.query("analyze lead");
      lap("old rows inserted");
      const c = await h.owner.connect();
      try {
        // pooled session: plans cached while the table was small would seq-scan the bulk-loaded one
        await c.query("discard plans");
        await c.query("begin");
        const n = (await c.query("select _lc_backfill_0700() as n")).rows[0].n as number;
        const locks = (
          await c.query(
            "select count(*)::int as n from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'",
          )
        ).rows[0].n as number;
        await c.query("commit");
        lap("backfill committed");
        assert.ok(n >= N, `${n} conversations linked`);
        assert.equal(locks, 0, "the backfill holds a table lock, no advisory lock per key");
      } finally {
        c.release();
      }
      const keys = (await admin.query("select count(*)::int as n from person_key where tenant_id = $1", [C.tenantId]))
        .rows[0].n as number;
      assert.equal(keys, N + N / 2, "one e-mail key per visitor plus the badge keys");
      // the live path (trigger) in one big transaction: at most 64 advisory buckets per tenant
      const t = await h.owner.connect();
      try {
        await t.query("discard plans");
        await t.query("begin");
        // a fresh test database has no statistics for the person tables (a production one does)
        await t.query("set local plan_cache_mode = force_custom_plan");
        await t.query("select set_config('app.tenant_id', $1, true)", [C.tenantId]);
        await t.query(
          `insert into lead (tenant_id, id, event_id, source, contact, captured_by, captured_by_principal, captured_at, trace_id, content_hash)
         select $1, gen_random_uuid(), $2, 'manual', jsonb_build_object('lastName', 'Live' || g, 'email', 'live' || g || '@many.test'),
                'booth', 'apikey:00000000-0000-4000-8000-000000000002', now(), 'trace', 'hash' from generate_series(1, 2000) g`,
          [C.tenantId, C.eventId],
        );
        lap("live bulk insert");
        const live = (
          await t.query(
            "select count(*)::int as n from pg_locks where pid = pg_backend_pid() and locktype = 'advisory'",
          )
        ).rows[0].n as number;
        await t.query("rollback");
        assert.ok(live <= 64, `${live} advisory locks for 2,000 new visitors in one transaction (bounded)`);
      } finally {
        t.release();
      }
    },
  );
});
