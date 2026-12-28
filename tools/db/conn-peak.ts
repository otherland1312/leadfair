// Samples pg_stat_activity while a test run is in progress and reports the peak number of
// connections (connection budget, ADR-038). Usage:
//   node --env-file-if-exists=.env tools/db/conn-peak.ts [--db <name>] [--ms 200] [--out file.json]
// Stops on SIGINT/SIGTERM and prints one JSON line: peak connections on the database, peak per
// harness file (application_name "lct:<file>:<pool>", set by tests/helpers/harness.ts) and the
// peak on the whole server.
import { writeFileSync } from "node:fs";
import pg from "pg";
import { requireEnv } from "@leadfair/db";

const arg = (k: string, d: string) => {
  const i = process.argv.indexOf(k);
  return i > 0 ? process.argv[i + 1]! : d;
};
const db = arg("--db", process.env.TEST_DATABASE_NAME ?? "leadfair_test");
const ms = Number(arg("--ms", "200"));
const out = arg("--out", "");

const c = new pg.Client({ connectionString: requireEnv("DATABASE_ADMIN_URL"), application_name: "conn-peak" });
await c.connect();
let samples = 0;
let peakDb = 0;
let peakDbAt = "";
let peakServer = 0;
const perFile = new Map<string, number>();
const perPool = new Map<string, number>();
let stopping = false;

const tick = async () => {
  const r = await c.query<{ app: string; n: number; total: number }>(
    `select coalesce(application_name, '') as app, count(*)::int as n, (select count(*)::int from pg_stat_activity where backend_type = 'client backend') as total
       from pg_stat_activity where datname = $1 and backend_type = 'client backend' and pid <> pg_backend_pid() group by 1`,
    [db],
  );
  samples++;
  const total = r.rows[0]?.total ?? 0;
  peakServer = Math.max(peakServer, total);
  const sum = r.rows.reduce((s, x) => s + x.n, 0);
  if (sum > peakDb) {
    peakDb = sum;
    peakDbAt = new Date().toISOString();
  }
  const files = new Map<string, number>();
  for (const x of r.rows) {
    const file = x.app.startsWith("lct:") ? x.app.split(":")[1]! : `(${x.app || "unnamed"})`;
    files.set(file, (files.get(file) ?? 0) + x.n);
    perPool.set(x.app || "(unnamed)", Math.max(perPool.get(x.app || "(unnamed)") ?? 0, x.n));
  }
  for (const [f, n] of files) perFile.set(f, Math.max(perFile.get(f) ?? 0, n));
};

const finish = async () => {
  if (stopping) return;
  stopping = true;
  const report = {
    db,
    samples,
    intervalMs: ms,
    peakDb,
    peakDbAt,
    peakServer,
    perFile: Object.fromEntries([...perFile].sort((a, b) => b[1] - a[1])),
    perPool: Object.fromEntries([...perPool].sort((a, b) => b[1] - a[1])),
  };
  const line = JSON.stringify(report);
  if (out) writeFileSync(out, line + "\n");
  console.log(line);
  await c.end().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", finish);
process.on("SIGTERM", finish);

while (!stopping) {
  await tick().catch(() => {});
  await new Promise((r) => setTimeout(r, ms));
}
