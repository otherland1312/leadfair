// One-time (idempotent) cluster setup with an admin connection: roles, database, schema rights.
// Used by docker compose dev, CI and the integration-test reset. Production: done by IaC (ADR-015).
//   node packages/db/src/bootstrap.ts [dbname] [--recreate]
import pg from "pg";
import {
  ROLE_APP,
  ROLE_JOBS,
  ROLE_OWNER,
  ROLE_PS_STORAGE,
  ROLE_SYNC,
  ROLE_SYNC_FEED,
  requireEnv,
  withDatabase,
} from "./env.ts";
import { dropSyncDb } from "./sync-db.ts";

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`bad identifier ${s}`);
  return `"${s}"`;
};

export async function bootstrap(opts: {
  adminUrl: string;
  db: string;
  ownerPassword: string;
  appPassword: string;
  jobsPassword: string;
  syncPassword?: string;
  storagePassword?: string;
  feedPassword?: string;
  appStatementTimeout?: string;
  recreate?: boolean;
}) {
  const admin = new pg.Client({ connectionString: opts.adminUrl });
  await admin.connect();
  try {
    for (const [role, pw, extra] of [
      [ROLE_OWNER, opts.ownerPassword, "NOSUPERUSER NOCREATEROLE NOBYPASSRLS"],
      [ROLE_APP, opts.appPassword, "NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT"],
      [ROLE_JOBS, opts.jobsPassword, "NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT"],
    ] as const) {
      const exists = (await admin.query("select 1 from pg_roles where rolname = $1", [role])).rowCount;
      const pwLit = admin.escapeLiteral(pw);
      await admin.query(`${exists ? "alter" : "create"} role ${ident(role)} login ${extra} password ${pwLit}`);
    }
    // Without a password an existing role keeps its login state (other checkouts may share the cluster).
    const role = async (name: string, pw: string | undefined, attrs: string) => {
      const exists = (await admin.query("select 1 from pg_roles where rolname = $1", [name])).rowCount;
      const login = pw ? `login password ${admin.escapeLiteral(pw)}` : exists ? "" : "nologin";
      await admin.query(`${exists ? "alter" : "create"} role ${ident(name)} ${login} ${attrs}`);
    };
    // PowerSync source role: replication in the sync database only, no RLS bypass
    await role(ROLE_SYNC, opts.syncPassword, "replication nobypassrls nosuperuser nocreatedb nocreaterole noinherit");
    // internal feed of the sync database: decodes the main database, never handed out
    await role(
      ROLE_SYNC_FEED,
      opts.feedPassword,
      "replication nobypassrls nosuperuser nocreatedb nocreaterole noinherit",
    );
    // PowerSync bucket storage: a separate, unprivileged owner
    await role(
      ROLE_PS_STORAGE,
      opts.storagePassword,
      "noreplication nobypassrls nosuperuser nocreatedb nocreaterole noinherit",
    );
    if (opts.recreate) await dropSyncDb(opts.adminUrl, opts.db);
    if (opts.recreate) await admin.query(`drop database if exists ${ident(opts.db)} with (force)`);
    const dbExists = (await admin.query("select 1 from pg_database where datname = $1", [opts.db])).rowCount;
    if (!dbExists) await admin.query(`create database ${ident(opts.db)} owner ${ident(ROLE_OWNER)}`);
  } finally {
    await admin.end();
  }
  const dbAdmin = new pg.Client({ connectionString: withDatabase(opts.adminUrl, opts.db) });
  await dbAdmin.connect();
  try {
    await dbAdmin.query(`revoke all on database ${ident(opts.db)} from public`);
    // no PowerSync role connects to the main database (its slots could decode every table)
    await dbAdmin.query(`revoke connect on database ${ident(opts.db)} from ${ident(ROLE_SYNC)}`);
    await dbAdmin.query(
      `grant connect on database ${ident(opts.db)} to ${ident(ROLE_APP)}, ${ident(ROLE_JOBS)}, ${ident(ROLE_SYNC_FEED)}`,
    );
    // no statement or idle transaction holds a pool connection for long (per database, so
    // other databases on a shared cluster keep their settings). Exports raise it locally.
    await dbAdmin.query(
      `alter role ${ident(ROLE_APP)} in database ${ident(opts.db)} set statement_timeout = ${dbAdmin.escapeLiteral(opts.appStatementTimeout ?? "5s")}`,
    );
    await dbAdmin.query(
      `alter role ${ident(ROLE_APP)} in database ${ident(opts.db)} set idle_in_transaction_session_timeout = '10s'`,
    );
    await dbAdmin.query(`alter role ${ident(ROLE_JOBS)} in database ${ident(opts.db)} set statement_timeout = '30s'`);
    await dbAdmin.query(
      `alter role ${ident(ROLE_JOBS)} in database ${ident(opts.db)} set idle_in_transaction_session_timeout = '30s'`,
    );
    // graphile-worker creates and owns its schema (it enables RLS on its private tables).
    await dbAdmin.query(`grant create on database ${ident(opts.db)} to ${ident(ROLE_JOBS)}`);
    await dbAdmin.query(`alter schema public owner to ${ident(ROLE_OWNER)}`);
    await dbAdmin.query("revoke all on schema public from public");
  } finally {
    await dbAdmin.end();
  }
}

if (import.meta.main) {
  const db = process.argv[2] ?? process.env.LEADFAIR_DB ?? "leadfair";
  await bootstrap({
    adminUrl: requireEnv("DATABASE_ADMIN_URL"),
    db,
    ownerPassword: requireEnv("LEADFAIR_OWNER_PASSWORD"),
    appPassword: requireEnv("LEADFAIR_APP_PASSWORD"),
    jobsPassword: requireEnv("LEADFAIR_JOBS_PASSWORD"),
    ...(process.env.LEADFAIR_SYNC_PASSWORD ? { syncPassword: process.env.LEADFAIR_SYNC_PASSWORD } : {}),
    ...(process.env.LEADFAIR_PS_STORAGE_PASSWORD ? { storagePassword: process.env.LEADFAIR_PS_STORAGE_PASSWORD } : {}),
    ...(process.env.LEADFAIR_SYNC_FEED_PASSWORD ? { feedPassword: process.env.LEADFAIR_SYNC_FEED_PASSWORD } : {}),
    recreate: process.argv.includes("--recreate"),
  });
  console.log(JSON.stringify({ msg: "bootstrap done", db }));
}
