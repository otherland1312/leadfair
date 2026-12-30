// @relation(TST-073, scope=file)
// Evaluates infra/powersync/sync-rules.yaml against Postgres the way PowerSync does for one token:
// parameter queries -> bucket parameters (from the token claims), data queries -> rows per output
// table. Supports exactly the query forms the rules use and fails loudly on anything else, so a
// change to the rules cannot silently escape the RLS contract test.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import type pg from "pg";

export interface Claims {
  sub: string;
  tid: string;
  evs: string[];
  mevs: string[];
}

interface BucketDef {
  parameters: string;
  data: string[];
}

export const RULES_PATH = join(import.meta.dirname, "../../infra/powersync/sync-rules.yaml");

export function loadRules(): Record<string, BucketDef> {
  const doc = parse(readFileSync(RULES_PATH, "utf8")) as { bucket_definitions: Record<string, BucketDef> };
  return doc.bucket_definitions;
}

/** Bucket parameter sets for one token. */
export function bucketParams(def: BucketDef, claims: Claims): Record<string, string>[] {
  const m = /^SELECT (.+?)(?: FROM json_each\(request\.jwt\(\) -> '(\w+)'\))?$/.exec(def.parameters.trim());
  if (!m) throw new Error(`unsupported parameter query: ${def.parameters}`);
  const cols = m[1]!.split(",").map((c) => c.trim());
  const each = m[2] ? ((claims as unknown as Record<string, string[]>)[m[2]] ?? []) : [null];
  return each.map((value) => {
    const out: Record<string, string> = {};
    for (const c of cols) {
      const cm = /^(.+) AS (\w+)$/.exec(c);
      if (!cm) throw new Error(`unsupported parameter column: ${c}`);
      const expr = cm[1]!.trim();
      const jwt = /^request\.jwt\(\) ->> '(\w+)'$/.exec(expr);
      if (jwt) out[cm[2]!] = String((claims as unknown as Record<string, unknown>)[jwt[1]!]);
      else if (expr === "request.user_id()") out[cm[2]!] = claims.sub;
      else if (expr === "value" && value !== null) out[cm[2]!] = value;
      else throw new Error(`unsupported parameter expression: ${expr}`);
    }
    return out;
  });
}

/** Run one data query for one bucket instance; returns the output table name and rows. */
export async function runDataQuery(
  q: Pick<pg.Client, "query">,
  sql: string,
  params: Record<string, string>,
): Promise<{ table: string; rows: Record<string, unknown>[] }> {
  const fm = /\bFROM ((?:\w+\.)?\w+)(?: AS (\w+))? WHERE /.exec(sql);
  if (!fm) throw new Error(`unsupported data query: ${sql}`);
  const values: string[] = [];
  const pgSql = sql
    .replace(fm[0], `FROM ${fm[1]} WHERE `)
    .replace(/\bbucket\.(\w+)/g, (_, k: string) => {
      if (!(k in params)) throw new Error(`unknown bucket parameter ${k}`);
      values.push(params[k]!);
      return `$${values.length}::text`;
    })
    // compare uuid columns as text like PowerSync does
    .replace(/\b(tenant_id|event_id|id) = \$/g, "$1::text = $");
  const r = await q.query(pgSql, values);
  return { table: fm[2] ?? fm[1]!, rows: r.rows };
}

/** Everything a device with these claims receives: output table -> row id -> row. */
export async function syncedRows(
  q: Pick<pg.Client, "query">,
  claims: Claims,
): Promise<Map<string, Map<string, Record<string, unknown>>>> {
  const out = new Map<string, Map<string, Record<string, unknown>>>();
  for (const def of Object.values(loadRules())) {
    for (const params of bucketParams(def, claims)) {
      for (const sql of def.data) {
        const { table, rows } = await runDataQuery(q, sql, params);
        if (!out.has(table)) out.set(table, new Map());
        for (const r of rows) out.get(table)!.set(String(r.id), r);
      }
    }
  }
  return out;
}

export const decodeClaims = (jwt: string): Claims =>
  JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as Claims;
