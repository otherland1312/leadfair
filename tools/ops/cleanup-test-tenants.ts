// One-off cleanup: delete the workspaces that the live PowerSync tests
// (tests/powersync/*.ps.test.ts, harness on LEADFAIR_DB) created in a development database, with all their rows,
// and the logins those tests made (ps-staff-*@live.test, owner-xxxxxxxx@ps….test).
//
//   node --env-file-if-exists=.env tools/ops/cleanup-test-tenants.ts --db leadfair_int            # dry run: lists only
//   node --env-file-if-exists=.env tools/ops/cleanup-test-tenants.ts --db leadfair_int --execute  # deletes
//
// Targets: tenants whose name matches ^Ps(Live|Other|Fresh|FreshOther|Wp1)[0-9a-f]{6}$ (the tests' names: a fixed
// prefix + a 6-hex tag); nothing else. Logins: app_user rows whose e-mail matches the tests' patterns and that are a
// member of no other workspace, with their sessions, second factors and sign-in links.
// How: one transaction as the admin role with session_replication_role = replica (append-only audit triggers and
// the sync projection triggers would refuse or redo the deletes), every base table with a tenant_id column (public
// and sync schemas), then the tenants, then the logins. Before COMMIT every foreign key that points into a touched
// table is checked for orphans; any orphan rolls the whole transaction back. The sync database (<db>_sync) follows
// through its logical feed (deletes replicate); PowerSync drops the buckets on its next checkpoint.
import pg from "pg";
import { requireEnv, withDatabase } from "@leadfair/db";

export const TENANT_NAME = /^Ps(Live|Other|Fresh|FreshOther|Wp1)[0-9a-f]{6}$/;
const TENANT_SQL = "^Ps(Live|Other|Fresh|FreshOther|Wp1)[0-9a-f]{6}$";
const LOGIN_SQL =
  "^(ps-staff-[0-9a-f]{6}@live\\.test|owner-[0-9a-f]{8}@ps(live|other|fresh|freshother|wp1)[0-9a-f]{6}\\.test)$";

export interface CleanupReport {
  db: string;
  executed: boolean;
  tenants: { id: string; name: string }[];
  logins: string[];
  rows: Record<string, number>;
}

type Q = pg.ClientBase;
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

async function tenantTables(c: Q): Promise<string[]> {
  const r = await c.query<{ s: string; t: string }>(
    `select c.table_schema as s, c.table_name as t from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE'
      where c.column_name = 'tenant_id' and c.table_schema in ('public', 'sync') order by 1, 2`,
  );
  return r.rows.map((x) => `${ident(x.s)}.${ident(x.t)}`);
}

/** Every FK whose referenced table is one we delete from: child rows without their parent are orphans. */
async function orphanChecks(c: Q, touched: Set<string>): Promise<{ name: string; sql: string }[]> {
  const r = await c.query<{ name: string; child: string; parent: string; ccols: string[]; pcols: string[] }>(
    `select k.conname as name, format('%I.%I', cn.nspname, cc.relname) as child, format('%I.%I', pn.nspname, pc.relname) as parent,
            array(select quote_ident(a.attname) from unnest(k.conkey) with ordinality u(n, o) join pg_attribute a on a.attrelid = k.conrelid and a.attnum = u.n order by u.o) as ccols,
            array(select quote_ident(a.attname) from unnest(k.confkey) with ordinality u(n, o) join pg_attribute a on a.attrelid = k.confrelid and a.attnum = u.n order by u.o) as pcols
       from pg_constraint k join pg_class cc on cc.oid = k.conrelid join pg_namespace cn on cn.oid = cc.relnamespace
       join pg_class pc on pc.oid = k.confrelid join pg_namespace pn on pn.oid = pc.relnamespace
      where k.contype = 'f'`,
  );
  return r.rows
    .filter((x) => touched.has(x.parent))
    .map((x) => ({
      name: `${x.child} -> ${x.parent} (${x.name})`,
      sql: `select count(*)::int as n from ${x.child} ch where ${x.ccols.map((col) => `ch.${col} is not null`).join(" and ")} and not exists (select 1 from ${x.parent} p where ${x.ccols.map((col, i) => `p.${x.pcols[i]} = ch.${col}`).join(" and ")})`,
    }));
}

export async function cleanupTestTenants(o: {
  adminUrl: string;
  db: string;
  execute: boolean;
  log?: (s: string) => void;
}): Promise<CleanupReport> {
  const log = o.log ?? ((s: string) => console.log(s));
  const c = new pg.Client({ connectionString: withDatabase(o.adminUrl, o.db) });
  await c.connect();
  const report: CleanupReport = { db: o.db, executed: false, tenants: [], logins: [], rows: {} };
  try {
    await c.query("begin");
    report.tenants = (
      await c.query<{ id: string; name: string }>("select id::text, name from tenant where name ~ $1 order by name", [
        TENANT_SQL,
      ])
    ).rows;
    const ids = report.tenants.map((t) => t.id);
    report.logins = (
      await c.query<{ email: string }>(
        `select u.email from app_user u where u.email ~ $1
            and not exists (select 1 from membership m where m.user_id = u.id and not (m.tenant_id = any($2::uuid[]))) order by 1`,
        [LOGIN_SQL, ids],
      )
    ).rows.map((r) => r.email);
    log(
      `${o.db}: ${report.tenants.length} test workspaces, ${report.logins.length} test logins${o.execute ? "" : " (dry run: nothing is deleted; add --execute)"}`,
    );
    for (const t of report.tenants) log(`  workspace ${t.name} ${t.id}`);
    for (const e of report.logins) log(`  login ${e}`);
    if (!ids.length && !report.logins.length) {
      await c.query("rollback");
      return report;
    }
    await c.query("set local session_replication_role = replica");
    const tables = await tenantTables(c);
    for (const t of tables) {
      const n = (await c.query(`delete from ${t} where tenant_id = any($1::uuid[])`, [ids])).rowCount ?? 0;
      if (n) report.rows[t] = n;
    }
    const users = (
      await c.query<{ id: string; issuer: string; subject: string }>(
        "select id::text, issuer, subject from app_user where email = any($1::text[])",
        [report.logins],
      )
    ).rows;
    const del = async (name: string, sql: string, params: unknown[]) => {
      const n = (await c.query(sql, params)).rowCount ?? 0;
      if (n) report.rows[name] = (report.rows[name] ?? 0) + n;
    };
    await del('"public"."tenant"', "delete from tenant where id = any($1::uuid[])", [ids]);
    await del(
      '"public"."auth_session"',
      "delete from auth_session where email = any($1::text[]) or (issuer, subject) in (select issuer, subject from app_user where id = any($2::uuid[]))",
      [report.logins, users.map((u) => u.id)],
    );
    await del(
      '"public"."user_mfa"',
      "delete from user_mfa where (issuer, subject) in (select issuer, subject from app_user where id = any($1::uuid[]))",
      [users.map((u) => u.id)],
    );
    await del('"public"."sign_in_link"', "delete from sign_in_link where email = any($1::text[])", [report.logins]);
    await del('"public"."app_user"', "delete from app_user where id = any($1::uuid[])", [users.map((u) => u.id)]);
    for (const [t, n] of Object.entries(report.rows))
      log(`  ${o.execute ? "deleted" : "would delete"} ${String(n).padStart(6)}  ${t}`);
    // integrity: no row may point at something we removed
    const touched = new Set([...tables, ...Object.keys(report.rows)].map((t) => t.replace(/"/g, "")));
    const checks = await orphanChecks(c, new Set([...touched].map((t) => t.split(".").map(ident).join("."))));
    const orphans: string[] = [];
    for (const k of checks) {
      const n = (await c.query<{ n: number }>(k.sql)).rows[0]!.n;
      if (n > 0) orphans.push(`${k.name}: ${n}`);
    }
    if (orphans.length) {
      await c.query("rollback");
      throw new Error(`rolled back: rows would be left pointing at deleted rows:\n  ${orphans.join("\n  ")}`);
    }
    if (o.execute) {
      await c.query("commit");
      report.executed = true;
      log("committed");
    } else {
      await c.query("rollback");
      log("dry run: rolled back (FK check passed)");
    }
    return report;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    await c.end();
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const db = args[args.indexOf("--db") + 1];
  if (!args.includes("--db") || !db || db.startsWith("--")) {
    console.error("usage: cleanup-test-tenants.ts --db <database> [--execute]   (dry run without --execute)");
    process.exit(2);
  }
  await cleanupTestTenants({ adminUrl: requireEnv("DATABASE_ADMIN_URL"), db, execute: args.includes("--execute") });
}
