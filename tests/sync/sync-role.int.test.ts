// @relation(REQ-NF-046, REQ-NF-043, scope=file)
// What the PowerSync source role can reach.
// PowerSync replicates from the separate sync database `<db>_sync`, which holds only
// the projections (sync.lead_v + sync.event_v, the team view, note log and consent texts; device-visible
// columns: no card images, trace ids, content hashes, score overrides), fed from the main database by
// logical replication. Grants and
// publications only bound SELECT and pgoutput; logical decoding is bounded by the DATABASE the slot
// is in. So the role must not be able to connect to the main database at all, and a test_decoding
// slot in the sync database must show nothing but the projections.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import pg from "pg";
import { ROLE_SYNC, requireEnv, syncDbName, withDatabase } from "@leadfair/db";
import { harness, TEST_DB, type Harness } from "../helpers/harness.ts";
import { RULES_PATH } from "../helpers/sync-rules.ts";
import { DEVICE_TABLES } from "@leadfair/sync-core";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";

let h: Harness;
let src: SyncSource;
let mirrorAdmin: pg.Client | undefined;
before(async () => {
  h = await harness();
  src = await openSyncSource();
  if (src.mode === "sync-db") {
    mirrorAdmin = new pg.Client({
      connectionString: withDatabase(requireEnv("DATABASE_ADMIN_URL"), syncDbName(TEST_DB)),
    });
    await mirrorAdmin.connect();
  }
});
after(async () => {
  await mirrorAdmin?.end();
  await src?.end();
  await h?.stop();
});
const noSyncDb = () =>
  src.mode === "sync-db"
    ? false
    : "no sync database (wal_level not logical or LEADFAIR_SYNC_FEED_PASSWORD / LEADFAIR_SYNC_PASSWORD unset)";

/** frozen contract (docs/sync-contract.md): the projections, sorted */
const PROJECTIONS = DEVICE_TABLES.map((t) => t.source).sort();
const NEVER = [
  "card_image",
  "trace_id",
  "content_hash",
  "score_override",
  "version",
  "contact",
  "created_at",
  "deleted_at",
  "extraction_attempts",
  "review_reasons",
];
const sourceUrl = (db: string) => {
  const u = new URL(withDatabase(requireEnv("DATABASE_URL"), db));
  u.username = ROLE_SYNC;
  u.password = process.env.LEADFAIR_SYNC_PASSWORD ?? "";
  return u.toString();
};

// @relation(REQ-NF-046, scope=range_start)
test("the main database publishes only the projections of the frozen contract, to the sync feed; no powersync publication there", async () => {
  const r = await h.owner.query(
    "select pubname, schemaname || '.' || tablename as t, attnames::text[] as attnames from pg_publication_tables order by 1, 2",
  );
  assert.deepEqual(
    r.rows.map((x) => `${x.pubname}:${x.t}`),
    PROJECTIONS.map((t) => `sync_feed:${t}`),
  );
  const lead = r.rows.find((x) => x.t === "sync.lead_v")!.attnames as string[];
  for (const c of NEVER) assert.ok(!lead.includes(c), `lead_v.${c} is not published`);
  for (const c of [
    "id",
    "tenant_id",
    "event_id",
    "first_name",
    "answers",
    "field_hlc",
    "captured_by_principal",
    "crm_status",
    "person_id",
    "rating",
  ])
    assert.ok(lead.includes(c), `lead_v.${c} is published`);
  // frozen contract: each projection holds exactly what the rules send (every query reading it) plus its bucket keys
  const cols = (
    await h.owner.query(
      "select table_name, array_agg(column_name::text order by ordinal_position) as c from information_schema.columns where table_schema = 'sync' group by 1",
    )
  ).rows;
  const rules = readFileSync(RULES_PATH, "utf8");
  for (const { table_name, c } of cols) {
    const contract = DEVICE_TABLES.find((t) => t.source === `sync.${table_name}`);
    assert.ok(contract, `sync.${table_name} is in the contract (@leadfair/sync-core DEVICE_TABLES)`);
    const sels = [...rules.matchAll(new RegExp(`SELECT (.+?) FROM sync\\.${table_name} AS (\\w+) `, "g"))];
    assert.ok(sels.length, `rules read sync.${table_name}`);
    for (const sel of sels) {
      const sent = sel[1]!.split(",").map((x) => x.trim());
      assert.equal(sel[2], contract.name, `sync.${table_name} is output as ${contract.name}`);
      assert.deepEqual(
        [...c].filter((x: string) => !contract.hidden.includes(x)).sort(),
        [...sent].sort(),
        `sync.${table_name} holds only what the rules send`,
      );
      assert.deepEqual(
        ["id", ...contract.columns.map((x) => x.name)].sort(),
        [...sent].sort(),
        `rules send exactly the contract columns of ${contract.name}`,
      );
    }
  }
});
// @relation(REQ-NF-046, scope=range_end)

test("no PowerSync role can connect to the main database (no slot there, so no decoding of its tables)", async () => {
  const r = await h.owner.query("select has_database_privilege($1, current_database(), 'connect') as src", [ROLE_SYNC]);
  assert.deepEqual(r.rows[0], { src: false });
  if (process.env.LEADFAIR_SYNC_PASSWORD) {
    const c = new pg.Client({ connectionString: sourceUrl(TEST_DB) });
    await assert.rejects(c.connect(), /CONNECT privilege|permission denied/);
  }
});

test("the source role: sync database only, NOBYPASSRLS, reads the projections through its policy, writes nothing", async (t) => {
  if (noSyncDb()) return t.skip(noSyncDb() as string);
  const role = await h.owner.query("select rolreplication, rolbypassrls, rolsuper from pg_roles where rolname = $1", [
    ROLE_SYNC,
  ]);
  assert.deepEqual(role.rows, [{ rolreplication: true, rolbypassrls: false, rolsuper: false }]);
  const tables = await mirrorAdmin!.query(
    "select n.nspname || '.' || c.relname as t, c.relrowsecurity as rls from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r' and n.nspname not in ('pg_catalog', 'information_schema') order by 1",
  );
  assert.deepEqual(
    tables.rows,
    PROJECTIONS.map((t) => ({ t, rls: true })),
    "the sync database holds the projections and nothing else",
  );
  const pub = await mirrorAdmin!.query(
    "select schemaname || '.' || tablename as t from pg_publication_tables where pubname = 'powersync' order by 1",
  );
  assert.deepEqual(
    pub.rows.map((x) => x.t),
    PROJECTIONS,
  );
  const c = new pg.Client({ connectionString: sourceUrl(syncDbName(TEST_DB)) });
  await c.connect();
  try {
    // PowerSync's snapshot query works without BYPASSRLS
    const ws = await h.workspace("SrcRead");
    const lead = h.lead(ws.eventId);
    assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead })).status, 200);
    await src.caughtUp();
    assert.equal(
      (await c.query("select * from sync.lead_v where tenant_id = $1", [ws.tenantId])).rowCount,
      1,
      "reads all tenants' rows through source_read",
    );
    await c.query("select * from sync.event_v limit 1");
    await assert.rejects(
      c.query("insert into sync.lead_v (tenant_id) values (gen_random_uuid())"),
      /permission denied/,
    );
    await assert.rejects(c.query("delete from sync.lead_v"), /permission denied/);
    await assert.rejects(c.query("create table public.x (a int)"), /permission denied/);
  } finally {
    await c.end();
  }
});

test("a test_decoding slot of the source role sees only the projections: no public.lead row, no card image", async (t) => {
  if (noSyncDb()) return t.skip(noSyncDb() as string);
  const slot = `s1s_m1_${randomUUID().slice(0, 8)}`;
  const c = new pg.Client({ connectionString: sourceUrl(syncDbName(TEST_DB)) });
  await c.connect();
  try {
    await c.query("select pg_create_logical_replication_slot($1, 'test_decoding')", [slot]);
    const ws = await h.workspace("Decode");
    const marker = `card-${randomUUID()}`;
    const png = Buffer.concat([Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), Buffer.from(marker)]).toString(
      "base64",
    );
    const lead = h.lead(ws.eventId, {
      cardImage: `data:image/png;base64,${png}`,
      contact: { firstName: "Dee", lastName: "Coder", email: "dee@decode.test", company: "Decode AG", jobTitle: "CTO" },
    });
    const put = await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    assert.equal(put.status, 200, put.text);
    // the base row really holds the image (what a decoding slot on the main database would see)
    assert.match(
      String(
        (await h.db.read(ws.tenantId, (q) => q.query("select card_image from lead where id = $1", [lead.id]))).rows[0]
          ?.card_image ?? "",
      ),
      /^data:image/,
    );
    await src.caughtUp();
    // The feed's apply worker commits asynchronously: the row is visible in the mirror before its commit record is
    // flushed, and a slot decodes flushed WAL only. Under load (parallel CI workers) that gap is longer than one call.
    const changes: string[] = [];
    for (const end = Date.now() + 10_000; ;) {
      changes.push(
        ...(
          await c.query<{ data: string }>("select data from pg_logical_slot_get_changes($1, null, null)", [slot])
        ).rows.map((r) => r.data),
      );
      // wait for this test's row: other tests write leads into the same feed at the same time
      if (
        changes.some((d) => d.startsWith("table sync.lead_v") && d.includes("first_name[text]:'Dee'")) ||
        Date.now() > end
      )
        break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const tables = new Set(changes.filter((d) => d.startsWith("table ")).map((d) => d.split(":")[0]));
    assert.ok(tables.has("table sync.lead_v"), `the projection row arrives: ${[...tables].join(", ")}`);
    assert.deepEqual(
      [...tables].filter((x) => !x!.startsWith("table sync.")),
      [],
      "no other table is decodable",
    );
    const all = changes.join("\n");
    for (const bad of [
      png,
      "data:image",
      "card_image",
      "trace_id",
      "score_override",
      "public.lead",
      "public.audit_log",
      "public.outbox_event",
    ])
      assert.ok(!all.includes(bad), `not in the decoded stream: ${bad}`);
    assert.match(all, /first_name\[text\]:'Dee'/, "decoding works, it just sees the projection only");
  } finally {
    await c.query("select pg_drop_replication_slot($1)", [slot]).catch(() => {});
    await c.end();
  }
});

test("the PowerSync bucket storage uses its own role without replication or data access", async () => {
  const r = await h.owner.query(
    "select rolreplication, rolbypassrls, rolsuper from pg_roles where rolname = 'leadfair_ps_storage'",
  );
  assert.deepEqual(r.rows, [{ rolreplication: false, rolbypassrls: false, rolsuper: false }]);
  const any = await h.owner.query(
    "select count(*)::int as n from information_schema.role_table_grants where grantee = 'leadfair_ps_storage'",
  );
  assert.equal(any.rows[0].n, 0, "no grants on the leadfair tables");
});
