// Database URLs. No defaults with credentials: everything comes from the environment (.env.example).
export const ROLE_OWNER = "leadfair_owner";
export const ROLE_APP = "leadfair_app";
/** owns the graphile_worker schema; no rights on tenant tables */
export const ROLE_JOBS = "leadfair_jobs";
// @relation(REQ-NF-046, scope=range_start)
/**
 * PowerSync source role (ADR-003): LOGIN REPLICATION NOBYPASSRLS, CONNECT on the
 * separate sync database `<db>_sync` ONLY (syncDbName), SELECT on its two projection tables. Logical
 * decoding is per database, so its slots see only the projections; it cannot connect to the main
 * database. Still an all-tenant secret for the device-visible columns (the sync rules scope them,
 * ): network-restricted, TLS, rotated. REPLICATION also
 * allows physical streaming where pg_hba has a `replication` line for it: production has none.
 * Created NOLOGIN when LEADFAIR_SYNC_PASSWORD is unset.
 */
export const ROLE_SYNC = "leadfair_ps_source";
// @relation(REQ-NF-046, scope=range_end)
/** Old replication role: kept NOLOGIN-compatible for migrations 0100/0101, no CONNECT on any current database. */
/**
 * Internal feed role: the sync database's subscription connects as it over the local socket
 * to the main database. REPLICATION (it decodes the main database), NOBYPASSRLS, SELECT on the
 * projections only; its password lives in pg_subscription (superuser-only). Never handed out.
 */
export const ROLE_SYNC_FEED = "leadfair_sync_feed";
/** The database PowerSync replicates from: the projections only, fed by logical replication. */
export const syncDbName = (db: string) => `${db}_sync`;
export const ROLE_PS_STORAGE = "leadfair_ps_storage";

export function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is not set (see .env.example)`);
  return v;
}

/** Same server/credentials, different database name. */
export function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${db}`;
  return u.toString();
}
