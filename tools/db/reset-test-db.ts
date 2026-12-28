// Recreates the integration-test database (TEST_DATABASE_NAME, default leadfair_test):
// bootstrap roles + database (admin URL), then migrations as the owner role, then the sync
// database `<db>_sync` with its feed (ADR-021), when wal_level = logical and LEADFAIR_SYNC_FEED_PASSWORD is set.
import { requireEnv, setupSyncDb, syncDbUnavailable, withDatabase } from "@leadfair/db";
import { bootstrap } from "../../packages/db/src/bootstrap.ts";
import { migrate } from "../../packages/db/src/migrate.ts";

const db = process.env.TEST_DATABASE_NAME ?? "leadfair_test";
const adminUrl = requireEnv("DATABASE_ADMIN_URL");
await bootstrap({
  adminUrl,
  db,
  ownerPassword: requireEnv("LEADFAIR_OWNER_PASSWORD"),
  appPassword: requireEnv("LEADFAIR_APP_PASSWORD"),
  jobsPassword: requireEnv("LEADFAIR_JOBS_PASSWORD"),
  ...(process.env.LEADFAIR_SYNC_PASSWORD ? { syncPassword: process.env.LEADFAIR_SYNC_PASSWORD } : {}),
  ...(process.env.LEADFAIR_SYNC_FEED_PASSWORD ? { feedPassword: process.env.LEADFAIR_SYNC_FEED_PASSWORD } : {}),
  // the live PowerSync tests sign in as the bucket-storage owner: without it the role stays nologin
  ...(process.env.LEADFAIR_PS_STORAGE_PASSWORD ? { storagePassword: process.env.LEADFAIR_PS_STORAGE_PASSWORD } : {}),
  recreate: true,
});
const applied = await migrate(
  withDatabase(requireEnv("DATABASE_OWNER_URL"), db),
  withDatabase(requireEnv("DATABASE_JOBS_URL"), db),
);
const why = await syncDbUnavailable(adminUrl);
const sync = why
  ? { skipped: why }
  : await setupSyncDb({ adminUrl, db, feedPassword: requireEnv("LEADFAIR_SYNC_FEED_PASSWORD") });
console.log(JSON.stringify({ msg: "test database ready", db, migrations: applied.length, sync }));
