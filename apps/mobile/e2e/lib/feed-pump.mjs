// Mirrors the sync projections of a device-test database into its sync database every 300 ms (upsert changed rows,
// delete gone ones), for a Postgres without a free logical-replication worker for the usual feed
// (max_logical_replication_workers). PowerSync then replicates from the sync database as usual. Started by
// backend.sh when the sync database has no subscription (FEED_PUMP=1, or the feed could not start); reads only
// PUMP_DB and PUMP_DB_sync.
//   PUMP_DB=leadfair_e2e node --env-file=.env apps/mobile/e2e/lib/feed-pump.mjs
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";

const admin = requireEnv("DATABASE_ADMIN_URL");
const src = new pg.Client({ connectionString: withDatabase(admin, process.env.PUMP_DB ?? "leadfair_e2e") });
const dst = new pg.Client({ connectionString: withDatabase(admin, `${process.env.PUMP_DB ?? "leadfair_e2e"}_sync`) });
await src.connect();
await dst.connect();
const tables = (
  await src.query(
    "select tablename as t from pg_publication_tables where pubname = 'sync_feed' and schemaname = 'sync' order by 1",
  )
).rows.map((r) => r.t);
const cols = new Map();
for (const t of tables)
  cols.set(
    t,
    (
      await dst.query(
        "select column_name as c from information_schema.columns where table_schema = 'sync' and table_name = $1 order by ordinal_position",
        [t],
      )
    ).rows.map((r) => r.c),
  );
console.log(JSON.stringify({ msg: "feed pump", tables }));

const q = (s) => `"${s.replace(/"/g, '""')}"`;
async function pass() {
  for (const t of tables) {
    const c = cols.get(t);
    const list = c.map(q).join(", ");
    const a = (await src.query(`select ${list}, md5(row(${list})::text) as h from sync.${q(t)}`)).rows;
    const b = new Map(
      (
        await dst.query(
          `select tenant_id::text || ':' || id::text as k, md5(row(${list})::text) as h from sync.${q(t)}`,
        )
      ).rows.map((r) => [r.k, r.h]),
    );
    const seen = new Set();
    for (const r of a) {
      const k = `${r.tenant_id}:${r.id}`;
      seen.add(k);
      if (b.get(k) === r.h) continue;
      const vals = c.map((x) => r[x]);
      const set = c
        .filter((x) => x !== "tenant_id" && x !== "id")
        .map((x) => `${q(x)} = excluded.${q(x)}`)
        .join(", ");
      await dst.query(
        `insert into sync.${q(t)} (${list}) values (${c.map((_, i) => `$${i + 1}`).join(", ")}) on conflict (tenant_id, id) do update set ${set}`,
        vals.map((v) => (v !== null && typeof v === "object" && !(v instanceof Date) ? JSON.stringify(v) : v)),
      );
    }
    for (const k of b.keys())
      if (!seen.has(k)) await dst.query(`delete from sync.${q(t)} where tenant_id::text || ':' || id::text = $1`, [k]);
  }
}
for (;;) {
  await pass().catch((e) => console.error(JSON.stringify({ msg: "pump error", error: String(e) })));
  await new Promise((r) => setTimeout(r, 300));
}
