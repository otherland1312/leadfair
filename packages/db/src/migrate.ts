// Forward-only SQL migrations. Files: packages/db/migrations/NNNN_name.sql.
// Each file runs in one transaction under an advisory lock; applied files are checksummed and an
// edited applied file is an error (expand/contract: write a new migration instead).
// After our migrations, graphile-worker's schema is migrated as leadfair_jobs (which owns it), and
// one SECURITY DEFINER function lets the app role enqueue jobs inside its own transactions.
//   node packages/db/src/migrate.ts            (uses DATABASE_OWNER_URL, DATABASE_JOBS_URL)
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { runMigrations } from "graphile-worker";
import { sha256hex } from "./canonical.ts";
import { ROLE_APP, requireEnv } from "./env.ts";

const DIR = join(import.meta.dirname, "../migrations");
const LOCK = 727_001;

export async function migrate(
  ownerUrl: string,
  jobsUrl: string,
  log: (m: string) => void = () => {},
): Promise<string[]> {
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  const applied: string[] = [];
  try {
    await c.query("select pg_advisory_lock($1)", [LOCK]);
    await c.query(`create table if not exists schema_migrations (
      version text primary key, checksum text not null, applied_at timestamptz not null default now())`);
    const done = new Map(
      (
        await c.query<{ version: string; checksum: string }>("select version, checksum from schema_migrations")
      ).rows.map((r) => [r.version, r.checksum]),
    );
    for (const f of readdirSync(DIR)
      .filter((f) => /^\d{4}_.+\.sql$/.test(f))
      .sort()) {
      const sql = readFileSync(join(DIR, f), "utf8");
      const sum = sha256hex(sql);
      const prev = done.get(f);
      if (prev) {
        if (prev !== sum) throw new Error(`migration ${f} was edited after it was applied`);
        continue;
      }
      await c.query("begin");
      try {
        await c.query(sql);
        await c.query("insert into schema_migrations (version, checksum) values ($1, $2)", [f, sum]);
        await c.query("commit");
      } catch (e) {
        await c.query("rollback");
        throw new Error(`migration ${f} failed: ${(e as Error).message}`);
      }
      applied.push(f);
      log(`applied ${f}`);
    }
    // graphile-worker schema (ADR-005 amendment), owned by the jobs role.
    const pool = new pg.Pool({ connectionString: jobsUrl, max: 2 });
    pool.on("error", (e) => log(`pool error: ${e.message}`));
    pool.on("connect", (client) => client.on("error", (e) => log(`client error: ${e.message}`)));
    try {
      await runMigrations({ pgPool: pool });
      // Enqueue gate for the app role: ids-only payload, namespaced task names, nothing else.
      await pool.query(`
        create or replace function graphile_worker.lc_add_job(p_identifier text, p_payload json, p_queue text,
            p_run_at timestamptz, p_max_attempts integer, p_job_key text) returns void
          language plpgsql security definer set search_path = graphile_worker, pg_temp as $fn$
          begin
            if p_identifier !~ '^[a-z0-9]+[.][a-z0-9._-]+$' then raise exception 'bad task identifier'; end if;
            perform graphile_worker.add_job(p_identifier, p_payload, queue_name => p_queue, run_at => p_run_at,
              max_attempts => p_max_attempts, job_key => p_job_key);
          end $fn$;
        revoke all on function graphile_worker.lc_add_job(text, json, text, timestamptz, integer, text) from public;
        grant usage on schema graphile_worker to ${ROLE_APP};
        grant execute on function graphile_worker.lc_add_job(text, json, text, timestamptz, integer, text) to ${ROLE_APP};`);
    } finally {
      await pool.end();
    }
  } finally {
    // ending the session releases the advisory lock too; unlock first so the intent is explicit
    await c.query("select pg_advisory_unlock($1)", [LOCK]).catch(() => undefined);
    await c.end();
  }
  return applied;
}

if (import.meta.main) {
  const applied = await migrate(requireEnv("DATABASE_OWNER_URL"), requireEnv("DATABASE_JOBS_URL"), (m) =>
    console.log(JSON.stringify({ msg: m })),
  );
  console.log(JSON.stringify({ msg: "migrations up to date", applied: applied.length }));
}
