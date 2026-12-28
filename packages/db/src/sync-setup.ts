// Setup for the self-hosted PowerSync service (ADR-003). Idempotent; runs after bootstrap and migrate.
//   pnpm sync:setup     (needs LEADFAIR_SYNC_PASSWORD, LEADFAIR_PS_STORAGE_PASSWORD,
//                        LEADFAIR_SYNC_FEED_PASSWORD and POWERSYNC_JWT_SECRET)
// Checks wal_level=logical, sets the logins of the PowerSync source and storage roles, creates the
// bucket-storage database, and sets up the sync database `<db>_sync` with its feed from the main
// database. PowerSync replicates from the sync database, never from the main database.
import pg from "pg";
import { ROLE_PS_STORAGE, ROLE_SYNC, requireEnv, syncDbName, withDatabase } from "./env.ts";
import { setupSyncDb } from "./sync-db.ts";

const adminUrl = requireEnv("DATABASE_ADMIN_URL");
const dataDb = process.env.LEADFAIR_DB ?? "leadfair";
const storageDb = process.env.POWERSYNC_STORAGE_DB ?? "leadfair_powersync";
const syncPw = requireEnv("LEADFAIR_SYNC_PASSWORD");
const storagePw = requireEnv("LEADFAIR_PS_STORAGE_PASSWORD");
const feedPw = requireEnv("LEADFAIR_SYNC_FEED_PASSWORD");
requireEnv("POWERSYNC_JWT_SECRET");
if (!/^[a-z_][a-z0-9_]*$/.test(storageDb)) throw new Error("bad POWERSYNC_STORAGE_DB");

const admin = new pg.Client({ connectionString: adminUrl });
await admin.connect();
try {
  const wal = (await admin.query("show wal_level")).rows[0].wal_level;
  if (wal !== "logical") {
    console.error(
      `wal_level is '${wal}'. Run once:\n  docker exec <db container> psql -U postgres -c "alter system set wal_level = logical"\nthen restart the db container.`,
    );
    process.exit(1);
  }
  const role = (await admin.query("select 1 from pg_roles where rolname = $1", [ROLE_SYNC])).rowCount;
  if (!role) throw new Error(`role ${ROLE_SYNC} missing: run pnpm db:bootstrap first`);
  await admin.query(`alter role ${ROLE_SYNC} login password ${admin.escapeLiteral(syncPw)}`);
  if (!(await admin.query("select 1 from pg_roles where rolname = $1", [ROLE_PS_STORAGE])).rowCount)
    throw new Error(`role ${ROLE_PS_STORAGE} missing: run pnpm db:bootstrap first`);
  await admin.query(`alter role ${ROLE_PS_STORAGE} login password ${admin.escapeLiteral(storagePw)}`);
  // a forgotten replication slot must not fill the disk; reloadable, no restart needed
  await admin.query("alter system set max_slot_wal_keep_size = '2GB'");
  await admin.query("select pg_reload_conf()");
  if (!(await admin.query("select 1 from pg_database where datname = $1", [storageDb])).rowCount) {
    await admin.query(`create database "${storageDb}" owner ${ROLE_PS_STORAGE}`);
  }
  await admin.query(`revoke connect on database "${storageDb}" from public`);
} finally {
  await admin.end();
}
const sync = await setupSyncDb({
  adminUrl,
  db: dataDb,
  feedPassword: feedPw,
  log: (m) => console.log(JSON.stringify({ msg: m })),
});
const data = new pg.Client({ connectionString: withDatabase(adminUrl, syncDbName(dataDb)) });
await data.connect();
try {
  const pub = await data.query(
    "select string_agg(schemaname || '.' || tablename, ',' order by 1) as t from pg_publication_tables where pubname = 'powersync'",
  );
  console.log(
    JSON.stringify({
      msg: "powersync setup ok",
      dataDb,
      sourceDb: sync.syncDb,
      subscription: sync.subscription,
      storageDb,
      published: pub.rows[0].t,
    }),
  );
} finally {
  await data.end();
}
console.log("Start it:  docker compose up -d powersync   (port POWERSYNC_PORT, default 8792)");
