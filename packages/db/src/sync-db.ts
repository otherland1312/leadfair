// The separate database PowerSync replicates from. Logical decoding is per database,
// so a slot of the PowerSync source role in `<db>_sync` can only ever see what this database holds:
// the projections. They are fed from the main database by native logical replication:
//   main db: publication `sync_feed` (the sync.* projections of 0600 + 0703), trigger-maintained
//   sync db: same tables (columns read from the main db), subscription `<db>_sync_feed` as the
//            internal feed role over the local socket; publication `powersync` for PowerSync.
// Idempotent; needs the admin URL, wal_level = logical and LEADFAIR_SYNC_FEED_PASSWORD.
// The subscription connects to the same cluster, so its slot is created first (CREATE SUBSCRIPTION
// cannot create a slot on its own cluster in the same command).
import pg from "pg";
import { ROLE_SYNC, ROLE_SYNC_FEED, syncDbName, withDatabase } from "./env.ts";

/** docs/sync-contract.md: the mirrored tables are the main database's `sync_feed` publication, not a fixed list. */
async function feedTables(c: pg.Client): Promise<string[]> {
  const r = await c.query<{ t: string }>(
    "select tablename::text as t from pg_publication_tables where pubname = 'sync_feed' and schemaname = 'sync' order by 1",
  );
  return r.rows.map((x) => x.t);
}

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s) || s.length > 63) throw new Error(`bad identifier ${s}`);
  return `"${s}"`;
};
const conninfoValue = (v: string) => `'${v.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
export const feedName = (db: string) => `${syncDbName(db)}_feed`;

async function withClient<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url, application_name: "leadfair-sync-db" });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Why the sync database cannot be set up here, or null. */
export async function syncDbUnavailable(
  adminUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  if (!env.LEADFAIR_SYNC_FEED_PASSWORD) return "LEADFAIR_SYNC_FEED_PASSWORD not set";
  const wal = await withClient(adminUrl, async (c) => (await c.query("show wal_level")).rows[0].wal_level as string);
  return wal === "logical" ? null : `wal_level is ${wal}, not logical`;
}

export async function setupSyncDb(o: {
  adminUrl: string;
  db: string;
  feedPassword: string;
  log?: (m: string) => void;
  waitMs?: number;
}) {
  const log = o.log ?? (() => {});
  const sdb = syncDbName(o.db);
  const name = feedName(o.db);
  ident(sdb);
  ident(name);
  const mainUrl = withDatabase(o.adminUrl, o.db);
  const syncUrl = withDatabase(o.adminUrl, sdb);

  // 1. main db: the feed publication (0600) and the column definitions to mirror
  let TABLES: string[] = [];
  const cols = await withClient(mainUrl, async (c) => {
    if (!(await c.query("select 1 from pg_publication where pubname = 'sync_feed'")).rowCount)
      throw new Error(`publication sync_feed missing in ${o.db}: run the migrations first`);
    TABLES = await feedTables(c);
    const out: Record<string, { defs: string[]; names: string[]; pk: string[]; adds: string[] }> = {};
    for (const t of TABLES) {
      const r = await c.query<{ name: string; type: string; notnull: boolean; dflt: string | null }>(
        `select a.attname as name, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull as notnull, pg_get_expr(d.adbin, d.adrelid) as dflt
           from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
          where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped order by a.attnum`,
        [`sync.${t}`],
      );
      const pk = await c.query<{ name: string }>(
        `select a.attname as name from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indrelid = $1::regclass and i.indisprimary order by array_position(i.indkey, a.attnum)`,
        [`sync.${t}`],
      );
      const defs = r.rows.map((x) => `${ident(x.name)} ${x.type}${x.notnull ? " not null" : ""}`);
      // a NOT NULL column added to a mirror that already holds rows needs the source's default (0807 note_entry_v.mentions)
      const adds = r.rows.map((x, i) => (x.notnull && x.dflt ? `${defs[i]} default ${x.dflt}` : defs[i]!));
      out[t] = { defs, names: r.rows.map((x) => x.name), pk: pk.rows.map((x) => x.name), adds };
    }
    return out;
  });

  // 2. cluster: the sync database, reachable by the PowerSync source role only
  const sock = await withClient(o.adminUrl, async (c) => {
    if (!(await c.query("select 1 from pg_database where datname = $1", [sdb])).rowCount) {
      await c.query(`create database ${ident(sdb)}`);
      log(`created database ${sdb}`);
    }
    await c.query(`revoke all on database ${ident(sdb)} from public`);
    await c.query(`grant connect on database ${ident(sdb)} to ${ident(ROLE_SYNC)}`);
    await c.query(`alter role ${ident(ROLE_SYNC_FEED)} password ${c.escapeLiteral(o.feedPassword)}`);
    await c.query(`alter role ${ident(ROLE_SYNC_FEED)} login`);
    const r = await c.query(
      "select split_part(current_setting('unix_socket_directories'), ',', 1) as dir, current_setting('port') as port",
    );
    return r.rows[0] as { dir: string; port: string };
  });

  // 3. sync db: mirrored tables (additive changes are applied), RLS for the source role, publication
  await withClient(syncUrl, async (c) => {
    await c.query("revoke all on schema public from public");
    await c.query("create schema if not exists sync");
    await c.query("revoke all on schema sync from public");
    for (const t of TABLES) {
      const { defs, names, pk, adds } = cols[t]!;
      ident(t);
      await c.query(
        `create table if not exists sync.${t} (${defs.join(", ")}, primary key (${pk.map(ident).join(", ")}))`,
      );
      const have = new Set(
        (
          await c.query<{ n: string }>(
            "select column_name as n from information_schema.columns where table_schema = 'sync' and table_name = $1",
            [t],
          )
        ).rows.map((x) => x.n),
      );
      for (let i = 0; i < names.length; i++)
        if (!have.has(names[i]!)) await c.query(`alter table sync.${t} add column ${adds[i]}`);
      // the source role is NOBYPASSRLS; it reads every row through this policy only
      await c.query(`alter table sync.${t} enable row level security`);
      await c.query(`drop policy if exists source_read on sync.${t}`);
      await c.query(`create policy source_read on sync.${t} for select to ${ident(ROLE_SYNC)} using (true)`);
    }
    await c.query(`grant usage on schema sync to ${ident(ROLE_SYNC)}`);
    await c.query(`grant select on ${TABLES.map((t) => `sync.${t}`).join(", ")} to ${ident(ROLE_SYNC)}`);
    if (!(await c.query("select 1 from pg_publication where pubname = 'powersync'")).rowCount) {
      await c.query(`create publication powersync for table ${TABLES.map((t) => `sync.${ident(t)}`).join(", ")}`);
    } else {
      const have = new Set(
        (
          await c.query<{ t: string }>(
            "select tablename::text as t from pg_publication_tables where pubname = 'powersync' and schemaname = 'sync'",
          )
        ).rows.map((x) => x.t),
      );
      const missing = TABLES.filter((t) => !have.has(t));
      if (missing.length)
        await c.query(`alter publication powersync add table ${missing.map((t) => `sync.${ident(t)}`).join(", ")}`);
    }
  });

  // 4. the feed: slot on the main db, then the subscription in the sync db
  await withClient(mainUrl, async (c) => {
    if (!(await c.query("select 1 from pg_replication_slots where slot_name = $1", [name])).rowCount) {
      await c.query("select pg_create_logical_replication_slot($1, 'pgoutput')", [name]);
    }
  });
  const conninfo = `host=${conninfoValue(sock.dir)} port=${sock.port} dbname=${conninfoValue(o.db)} user=${ROLE_SYNC_FEED} password=${conninfoValue(o.feedPassword)} application_name=${name}`;
  await withClient(syncUrl, async (c) => {
    if ((await c.query("select 1 from pg_subscription where subname = $1", [name])).rowCount) {
      await c.query(`alter subscription ${ident(name)} connection ${c.escapeLiteral(conninfo)}`);
      await c.query(`alter subscription ${ident(name)} refresh publication`);
    } else {
      await c.query(
        `create subscription ${ident(name)} connection ${c.escapeLiteral(conninfo)} publication sync_feed with (create_slot = false, slot_name = ${c.escapeLiteral(name)}, copy_data = true)`,
      );
      log(`created subscription ${name}`);
    }
    // initial copy done = every table in state r(eady)
    const end = Date.now() + (o.waitMs ?? 60_000);
    for (;;) {
      const r = await c.query(
        "select count(*) filter (where srsubstate <> 'r')::int as pending, count(*)::int as n from pg_subscription_rel",
      );
      if (r.rows[0].n === TABLES.length && r.rows[0].pending === 0) break;
      if (Date.now() > end)
        throw new Error(`subscription ${name}: initial copy not done after ${o.waitMs ?? 60_000} ms`);
      await new Promise((res) => setTimeout(res, 200));
    }
  });
  return { syncDb: sdb, subscription: name };
}

/** True when `<db>_sync` exists with its subscription. */
export async function syncDbReady(adminUrl: string, db: string): Promise<boolean> {
  return withClient(adminUrl, async (c) => {
    if (!(await c.query("select 1 from pg_database where datname = $1", [syncDbName(db)])).rowCount) return false;
    return withClient(
      withDatabase(adminUrl, syncDbName(db)),
      async (s) => !!(await s.query("select 1 from pg_subscription where subname = $1", [feedName(db)])).rowCount,
    );
  });
}

/** Drop `<db>_sync`: its subscription, the feed slot on the main db, slots in the sync db (PowerSync), the database. */
export async function dropSyncDb(adminUrl: string, db: string) {
  const sdb = syncDbName(db);
  const name = feedName(db);
  const exists = await withClient(
    adminUrl,
    async (c) => !!(await c.query("select 1 from pg_database where datname = $1", [sdb])).rowCount,
  );
  if (exists) {
    await withClient(withDatabase(adminUrl, sdb), async (c) => {
      for (const { subname } of (
        await c.query<{ subname: string }>(
          "select subname from pg_subscription where subdbid = (select oid from pg_database where datname = current_database())",
        )
      ).rows) {
        await c.query(`alter subscription ${ident(subname)} disable`);
        await c.query(`alter subscription ${ident(subname)} set (slot_name = none)`);
        await c.query(`drop subscription ${ident(subname)}`);
      }
    });
  }
  await withClient(adminUrl, async (c) => {
    // slots: the feed slot (main db) and any left in the sync db; wait until their walsenders are gone
    const end = Date.now() + 20_000;
    for (;;) {
      const slots = (
        await c.query<{ slot_name: string; active_pid: number | null }>(
          "select slot_name, active_pid from pg_replication_slots where slot_name = $1 or database = $2",
          [name, sdb],
        )
      ).rows;
      if (!slots.length) break;
      for (const s of slots) {
        if (s.active_pid) await c.query("select pg_terminate_backend($1)", [s.active_pid]);
        else await c.query("select pg_drop_replication_slot($1)", [s.slot_name]).catch(() => {});
      }
      if (Date.now() > end)
        throw new Error(`replication slots still in use: ${slots.map((s) => s.slot_name).join(", ")}`);
      await new Promise((res) => setTimeout(res, 200));
    }
    if (exists) await c.query(`drop database if exists ${ident(sdb)} with (force)`);
  });
}
