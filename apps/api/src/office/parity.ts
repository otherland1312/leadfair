// @relation(US-421-AC3, REQ-F-080, US-421, scope=file)
// UI-vs-OpenAPI parity. The UI write-action inventory is generated from the
// console sources (every literal `api("POST"|"PUT"|"PATCH"|"DELETE", path)` and `v1(...)` call); the API side is
// the generated OpenAPI document (docs/api/openapi.json, drift-checked against the code by v1.test.ts).
// Parity = every UI write action in the domains (leads, events, questionnaires, mappings; plus
// webhooks) is an OpenAPI operation with the same permission (`x-required-scope` = the /api route's
// policy action). Known gaps live in requirements/api-parity.json and may only shrink (like the story gate).
// The console routes without a /v1 resource of their own have a /v1 operation that stands for
// them (`x-console-route`, v1/console.ts); the gap list is empty.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface UiWrite {
  method: string;
  /** normalised: template parts and path params as ":p", no query */
  path: string;
  file: string;
}

const CALL = /\b(api|v1)(?:<[^>]*>)?\(\s*"(POST|PUT|PATCH|DELETE)"\s*,\s*(["`])([^"`]*)\3/g;
/** `api(cond ? "PUT" : "DELETE", path)` counts as both writes */
const TERNARY = /\b(api|v1)(?:<[^>]*>)?\(\s*[^"`,()]+\?\s*"([A-Z]+)"\s*:\s*"([A-Z]+)"\s*,\s*(["`])([^"`]*)\4/g;
/** any other call whose method is not a literal cannot be classified: it fails the check */
const DYNAMIC =
  /\b(api|v1)(?:<[^>]*>)?\(\s*(?!"(?:GET|POST|PUT|PATCH|DELETE)")(?![^,()]*\?\s*"[A-Z]+"\s*:\s*"[A-Z]+")[^\s)]/g;

export const normalisePath = (p: string) =>
  p
    .replace(/\$\{[^}]*\}/g, ":p")
    .replace(/\?.*$/, "")
    .replace(/\{[^}/]+\}/g, ":p")
    .replace(/\/:[A-Za-z_]+/g, "/:p")
    .replace(/\/+$/, "");

export function scanSources(files: { path: string; text: string }[]): { writes: UiWrite[]; dynamic: string[] } {
  const writes: UiWrite[] = [];
  const dynamic: string[] = [];
  for (const f of files) {
    for (const m of f.text.matchAll(CALL)) writes.push({ method: m[2]!, path: normalisePath(m[4]!), file: f.path });
    for (const m of f.text.matchAll(TERNARY))
      for (const meth of [m[2]!, m[3]!])
        if (meth !== "GET") writes.push({ method: meth, path: normalisePath(m[5]!), file: f.path });
    for (const m of f.text.matchAll(DYNAMIC)) {
      // the helpers' own definitions are not calls
      const line = f.text.slice(0, m.index).split("\n").length;
      const src = f.text.split("\n")[line - 1] ?? "";
      if (/function\s+(api|v1)\b|export async function|\b(api|v1)(<[^>]*>)?\(\s*\)/.test(src)) continue;
      dynamic.push(`${f.path}:${line}`);
    }
  }
  return { writes, dynamic };
}

export function consoleSources(root: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(n) && !/\.test\.tsx?$/.test(n))
        out.push({ path: relative(root, p), text: readFileSync(p, "utf8") });
    }
  };
  walk(join(root, "apps/console/src"));
  return out;
}

export interface ParityConfig {
  /** first matching rule wins: [regex on "METHOD path", domain] */
  domains: [string, string][];
  // @relation(REQ-F-080, scope=range_start)
  /** Domains (+ webhooks) */
  scope: string[];
  // @relation(REQ-F-080, scope=range_end)
  /** POST calls that do not change anything (dry runs, previews, searches) */
  reads: string[];
  /** "METHOD /api/path" -> OpenAPI operationId with the same permission */
  mapped: Record<string, string>;
  /** "METHOD /v1/path" called by the console -> the permission the console action needs (compared with x-required-scope) */
  v1Permissions: Record<string, string>;
  /** "METHOD /api/path" -> { owner, note }: in scope, no OpenAPI operation yet (shrink only) */
  gaps: Record<string, { owner: string; note: string }>;
  /** console calls of routes that exist only in a development server (AUTH_MODE=dev), with the reason */
  devOnly?: Record<string, string>;
}

export interface OpenApiOp {
  method: string;
  path: string;
  operationId: string;
  scope: string | null;
  /** the console route the operation stands for (x-console-route), normalised */
  consoleRoute: string | null;
  /** the operation needs credentials but no policy action (sign-up, sign-out) */
  bearerOnly: boolean;
}

export function openApiOps(doc: any): OpenApiOp[] {
  const ops: OpenApiOp[] = [];
  for (const [p, item] of Object.entries<any>(doc.paths ?? {})) {
    for (const [m, o] of Object.entries<any>(item)) {
      if (!o || typeof o !== "object" || !o.operationId) continue;
      const cr = typeof o["x-console-route"] === "string" ? (o["x-console-route"] as string).split(" ") : null;
      const bearerOnly = !o["x-required-scope"] && Array.isArray(o.security) && o.security.length > 0;
      ops.push({
        method: m.toUpperCase(),
        path: normalisePath(p),
        operationId: o.operationId,
        scope: o["x-required-scope"] ?? null,
        consoleRoute: cr ? `${cr[0]} ${normalisePath(cr[1]!)}` : null,
        bearerOnly,
      });
    }
  }
  return ops;
}

/** the first `need(c, "<action>"` after the route's registration in the API sources */
export function routeAction(apiSources: { path: string; text: string }[], method: string, path: string): string | null {
  for (const f of apiSources) {
    const re = new RegExp(`app\\.${method.toLowerCase()}\\(\\s*"([^"]+)"`, "g");
    for (const m of f.text.matchAll(re)) {
      if (normalisePath(m[1]!) !== path) continue;
      const body = f.text.slice(m.index!, m.index! + 2500);
      const a = /need\(c,\s*"([a-z_]+\.[a-z_]+)"/.exec(body);
      return a ? a[1]! : null;
    }
  }
  return null;
}

export interface ParityReport {
  inventory: { key: string; domain: string; files: string[] }[];
  unclassified: string[];
  dynamic: string[];
  /** in-scope UI write actions without an OpenAPI operation and not listed as a gap: must be empty */
  diff: string[];
  /** listed gaps that are covered now (remove them from the list) or no longer called by the UI */
  staleGaps: string[];
  /** mapped pairs whose operation is missing or whose permission differs */
  mismatches: string[];
}

export function parity(
  files: { path: string; text: string }[],
  apiSources: { path: string; text: string }[],
  doc: any,
  cfg: ParityConfig,
): ParityReport {
  const { writes, dynamic } = scanSources(files);
  const ops = openApiOps(doc);
  const byKey = new Map<string, string[]>();
  for (const w of writes) byKey.set(`${w.method} ${w.path}`, [...(byKey.get(`${w.method} ${w.path}`) ?? []), w.file]);
  const domainOf = (key: string) => cfg.domains.find(([re]) => new RegExp(re).test(key))?.[1] ?? null;
  const inventory = [...byKey.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, fs]) => ({ key, domain: domainOf(key) ?? "?", files: [...new Set(fs)] }));
  const unclassified = inventory.filter((x) => x.domain === "?").map((x) => x.key);
  const diff: string[] = [];
  const mismatches: string[] = [];
  const staleV1: string[] = [];
  const opOf = (key: string) => {
    const [m, p] = key.split(" ") as [string, string];
    return ops.find((o) => o.method === m && o.path === p) ?? null;
  };
  for (const x of inventory) {
    if (!cfg.scope.includes(x.domain) || cfg.reads.includes(x.key)) continue;
    if (x.key.split(" ")[1]!.startsWith("/v1/")) {
      const op = opOf(x.key);
      const want = cfg.v1Permissions?.[x.key];
      // the /v1 operation must exist AND advertise the permission the console action needs
      if (!op || !want || op.scope !== want) {
        if (!cfg.gaps[x.key])
          diff.push(
            op ? `${x.key} (permission: console ${want ?? "undeclared"} vs ${op.operationId} ${op.scope})` : x.key,
          );
      } else if (cfg.gaps[x.key]) staleV1.push(x.key);
      continue;
    }
    if (cfg.devOnly?.[x.key]) continue;
    // a /v1 operation that stands for this console route (same body schema, the console's own checks
    // behind the /v1 gate; the per-role equality of the two is tests/office/v1-console.int.test.ts)
    const bridge = ops.find((o) => o.consoleRoute === x.key);
    if (bridge) {
      if (cfg.gaps[x.key]) staleV1.push(x.key);
      continue;
    }
    const mapped = cfg.mapped[x.key];
    if (mapped) {
      const op = ops.find((o) => o.operationId === mapped);
      const [m, p] = x.key.split(" ") as [string, string];
      const action = routeAction(apiSources, m, p);
      if (!op) mismatches.push(`${x.key}: operation ${mapped} not in the OpenAPI document`);
      else if (op.scope !== action) mismatches.push(`${x.key}: permission ${action} vs ${mapped} ${op.scope}`);
      continue;
    }
    if (!cfg.gaps[x.key]) diff.push(x.key);
  }
  const called = new Set(inventory.map((x) => x.key));
  const staleGaps = [
    ...Object.keys(cfg.gaps).filter((g) => !called.has(g) || Boolean(cfg.mapped[g])),
    ...staleV1,
    ...Object.keys(cfg.devOnly ?? {}).filter((g) => !called.has(g)),
  ];
  return { inventory, unclassified, dynamic, diff, staleGaps, mismatches };
}
