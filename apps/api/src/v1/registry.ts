// Operation registry of the public API (SPEC-17, ADR-001): one definition per operation is both the
// Hono route (parameter/body validation, auth, policy, rate limit, problem+json errors, response
// validation) and the OpenAPI 3.1 operation. The OpenAPI document is generated from these
// definitions and the domain Zod schemas, so the contract cannot drift from the code.
import type { Context } from "hono";
import { z } from "zod";
import { can, type Action } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";
import { log } from "../obs/log.ts";
import { DbUnavailableError, TenantBusyError } from "@leadfair/db";
import { ApiProblem, fromZod, problem, problemResponse } from "./problem.ts";
import type { App } from "../http/index.ts";

export interface ResponseSpec {
  description: string;
  schema?: z.ZodType;
  /** default application/json (application/problem+json for >= 400) */
  contentType?: string;
  /** several possible media types (file downloads) */
  contentTypes?: readonly string[];
  /** documented response headers (names from HEADER_DOCS) */
  headers?: readonly string[];
}

export interface HeaderParam {
  name: string;
  required: boolean;
  description: string;
  schema: z.ZodType;
}

export interface OpCtx<P, Q, B> {
  c: Context;
  /** set for every operation with an `action` */
  p: Principal;
  params: P;
  query: Q;
  body: B;
  requestId: string;
  /** JSON response, validated against the declared schema (fails loudly outside production) */
  json<T>(status: number, schema: z.ZodType<T>, data: T, headers?: Record<string, string>): Response;
}

export interface OpDef<
  P extends z.ZodObject | undefined = undefined,
  Q extends z.ZodObject | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
> {
  method: "get" | "post" | "put" | "patch" | "delete";
  /** OpenAPI style: /v1/leads/{leadId} */
  path: string;
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  /** policy action required; undefined = public (no authentication) */
  action?: Action;
  /** further actions the caller must hold as well (documented as x-also-required-scopes) */
  alsoRequires?: Action[];
  /** actions that stand in for `action` (documented as x-alternative-scopes; the handler narrows them, e.g. own leads) */
  alternatives?: Action[];
  /** "bearer": no policy action, but the operation needs credentials (a signed-in user); the handler checks them */
  security?: "bearer";
  // @relation(REQ-F-080, scope=range_start)
  /** the console route this operation stands for (UI-vs-OpenAPI parity) */
  consoleRoute?: string;
  // @relation(REQ-F-080, scope=range_end)
  /** body cap in bytes (default BODY_LIMIT_V1) */
  maxBody?: number;
  /**
   * body issues the JSON Schema cannot express (refinements, limits after trimming or normalising,
   * the safe-integer range) answer 422 rule_violation; shape errors (types, unknown keys, enum values) stay 400
   */
  rulesAs422?: boolean;
  params?: P;
  query?: Q;
  body?: B;
  bodyContentType?: "application/json" | "application/x-www-form-urlencoded";
  headers?: HeaderParam[];
  responses: Record<number, ResponseSpec>;
  /** OpenAPI links per success status (stateful testing) */
  links?: Record<
    number,
    Record<string, { operationId: string; parameters: Record<string, string>; description?: string }>
  >;
  /** skip the per-principal rate limit (the operation applies its own) */
  ownRateLimit?: boolean;
  /** errors as RFC 6749 JSON (`{error, error_description}`) instead of problem+json (token endpoint) */
  errorFormat?: "oauth";
  handler(ctx: OpCtx<Inf<P>, Inf<Q>, Inf<B>>): Promise<Response>;
}

type Inf<T> = T extends z.ZodType ? z.infer<T> : undefined;

export type AnyOp = OpDef<any, any, any>;

export const defineOp = <
  P extends z.ZodObject | undefined = undefined,
  Q extends z.ZodObject | undefined = undefined,
  B extends z.ZodType | undefined = undefined,
>(
  d: OpDef<P, Q, B>,
): AnyOp => d as AnyOp;

export interface MountDeps {
  authenticate(c: Context): Promise<Principal | null>;
  /** rate limit for an authenticated principal; returns headers to add, or throws a 429 problem */
  rateLimit(p: Principal): Record<string, string>;
  production: boolean;
}

/** Zod issue codes of the body's shape (what the JSON Schema states exactly) */
const SHAPE_ISSUES = new Set([
  "invalid_type",
  "unrecognized_keys",
  "invalid_union",
  "invalid_value",
  "invalid_key",
  "invalid_element",
]);

const honoPath = (p: string) => p.replace(/\{(\w+)\}/g, ":$1");

function parseOrThrow<T extends z.ZodType>(schema: T, value: unknown, where: string): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw fromZod(where, r.error);
  return r.data;
}

/** Single-valued query object (a repeated parameter is a client error). */
function queryObject(c: Context): Record<string, string> {
  const all = c.req.queries();
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(all)) {
    if (v.length > 1) problem(400, "validation_failed", `query parameter ${k} given more than once`);
    out[k] = v[0]!;
  }
  return out;
}

async function readBody(c: Context, op: AnyOp): Promise<unknown> {
  const ct = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const want = op.bodyContentType ?? "application/json";
  const raw = await c.req.text();
  if (!raw.length) return undefined;
  if (ct !== want) problem(415, "unsupported_media_type", `the request body must be ${want}`);
  if (want === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(raw);
    const out: Record<string, string> = {};
    for (const [k, v] of params) {
      if (k in out) problem(400, "invalid_request", `parameter ${k} given more than once`);
      out[k] = v;
    }
    if (hasNul(out)) nulProblem();
    return out;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return problem(400, "invalid_json", "the request body is not valid JSON");
  }
  if (hasNul(parsed)) nulProblem();
  return parsed;
}

/** Postgres text and jsonb cannot hold U+0000: refuse it up front (422) instead of failing in SQL. */
const NUL_DETAIL = "strings must not contain the NUL character (U+0000)";
const nulProblem = () => problem(422, "unsupported_character", NUL_DETAIL);
function hasNul(v: unknown, depth = 0): boolean {
  if (typeof v === "string") return v.includes("\u0000");
  if (depth > 64 || v === null || typeof v !== "object") return false;
  for (const [k, x] of Object.entries(v)) if (k.includes("\u0000") || hasNul(x, depth + 1)) return true;
  return false;
}

export function mountOps(app: App, ops: readonly AnyOp[], deps: MountDeps) {
  const seen = new Set<string>();
  for (const op of ops) {
    const key = `${op.method} ${op.path}`;
    if (seen.has(key) || seen.has(op.operationId)) throw new Error(`duplicate operation ${key} / ${op.operationId}`);
    seen.add(key);
    seen.add(op.operationId);
    app.on(op.method.toUpperCase(), honoPath(op.path), async (c: Context) => {
      const requestId = (c.get("requestId") as string | undefined) ?? "unknown";
      let rateHeaders: Record<string, string> = {};
      try {
        let p: Principal | null = null;
        if (op.action) {
          p = await deps.authenticate(c);
          if (!p)
            problem(401, "unauthenticated", "a valid API key or access token is required", {
              headers: { "www-authenticate": 'Bearer realm="leadfair"' },
            });
          if (!op.ownRateLimit) rateHeaders = deps.rateLimit(p!);
          let d = can(p!, op.action);
          if (!d.allow && op.alternatives?.some((a) => can(p!, a).allow)) d = { allow: true };
          for (const a of op.alsoRequires ?? []) if (d.allow) d = can(p!, a);
          if (!d.allow) {
            problem(
              403,
              d.reason === "mfa_required" ? "mfa_required" : "forbidden",
              `this operation needs ${[op.action, ...(op.alsoRequires ?? [])].join(" and ")}`,
              d.reason === "key_scope"
                ? {
                    headers: {
                      "www-authenticate": `Bearer realm="leadfair", error="insufficient_scope", scope="${op.action}"`,
                    },
                  }
                : undefined,
            );
          }
        }
        // documented header parameters: a present header must match its schema (missing required
        // ones are the handler's call: 400 for Idempotency-Key, 428 for If-Match, RFC 6585)
        for (const hp of op.headers ?? []) {
          const v = c.req.header(hp.name);
          if (v === undefined) continue;
          const r = hp.schema.safeParse(v);
          if (!r.success)
            problem(400, "validation_failed", `invalid ${hp.name} header`, {
              errors: r.error.issues.slice(0, 5).map((i) => ({ path: `header.${hp.name}`, message: i.message })),
            });
        }
        const params = op.params ? parseOrThrow(op.params, c.req.param(), "path") : undefined;
        const query = op.query ? parseOrThrow(op.query, queryObject(c), "query") : undefined;
        let body: unknown;
        if (op.body) {
          const raw = await readBody(c, op);
          // no body at all means "{}" (or absent, when the schema allows it); an explicit JSON `null` is a body and is validated as such
          const input = raw !== undefined ? raw : op.body.safeParse(undefined).success ? undefined : {};
          if (op.rulesAs422) {
            const r = op.body.safeParse(input);
            if (!r.success) {
              const p0 = fromZod("body", r.error);
              if (r.error.issues.every((i: z.core.$ZodIssue) => !SHAPE_ISSUES.has(i.code)))
                throw new ApiProblem(422, "rule_violation", "the body breaks a rule beyond its schema", {
                  errors: p0.errors ?? [],
                });
              throw p0;
            }
            body = r.data;
          } else body = parseOrThrow(op.body, input, "body");
        }
        const json = <T>(status: number, schema: z.ZodType<T>, data: T, headers: Record<string, string> = {}) => {
          const r = schema.safeParse(data);
          if (!r.success) {
            log("error", "v1 response does not match its schema", {
              operationId: op.operationId,
              issues: r.error.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`),
            });
            if (!deps.production) throw new Error(`response of ${op.operationId} does not match its schema`);
          }
          return new Response(JSON.stringify(r.success ? r.data : data), {
            status,
            headers: { "content-type": "application/json", "cache-control": "no-store", ...rateHeaders, ...headers },
          });
        };
        // a deadlock or serialization failure rolled the whole transaction back: run the operation
        // again (twice at most) instead of answering 500 (Postgres picks a victim under contention)
        let res: Response;
        for (let attempt = 0; ; attempt++) {
          try {
            res = await op.handler({ c, p: p!, params, query, body, requestId, json });
            break;
          } catch (e) {
            const code = (e as { code?: string })?.code;
            if ((code !== "40P01" && code !== "40001") || attempt >= 2) throw e;
            log("warn", "v1 transaction retried", { operationId: op.operationId, code, attempt });
            await new Promise((r) => setTimeout(r, 20 + Math.random() * 80));
          }
        }
        for (const [k, v] of Object.entries(rateHeaders)) if (!res.headers.has(k)) res.headers.set(k, v);
        return res;
      } catch (e) {
        if (e instanceof ApiProblem && op.errorFormat === "oauth" && e.status < 500) {
          return new Response(
            JSON.stringify({
              error: e.status === 415 ? "invalid_request" : "invalid_request",
              error_description: e.detail ?? e.code,
            }),
            {
              status: 400,
              headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" },
            },
          );
        }
        if (e instanceof ApiProblem) return problemResponse(e, requestId, c.req.path, rateHeaders);
        // on /v1 too: a bounded pool wait ran out -> 503; this workspace holds
        // its fair share of database connections -> 429. Both transient, with a jittered Retry-After.
        if (e instanceof DbUnavailableError) {
          log("warn", "database unavailable", { reason: e.reason, err: e.message, path: c.req.path });
          return problemResponse(
            new ApiProblem(503, "service_busy", "the service is busy, retry later", {
              headers: { "retry-after": String(2 + Math.floor(Math.random() * 4)) },
            }),
            requestId,
            c.req.path,
            rateHeaders,
          );
        }
        if (e instanceof TenantBusyError) {
          log("warn", "tenant over its database share", { err: e.message, path: c.req.path });
          return problemResponse(
            new ApiProblem(429, "workspace_busy", "too many concurrent requests for this workspace, retry later", {
              headers: { "retry-after": String(1 + Math.floor(Math.random() * 4)) },
            }),
            requestId,
            c.req.path,
            rateHeaders,
          );
        }
        log("error", "v1 unhandled error", {
          operationId: op.operationId,
          err: (e as Error).message,
          stack: (e as Error).stack?.split("\n").slice(0, 4).join(" | "),
        });
        return problemResponse(
          new ApiProblem(
            500,
            "internal_error",
            "an internal error occurred; quote the request id when you contact support",
          ),
          requestId,
          c.req.path,
          rateHeaders,
        );
      }
    });
  }
  // Unknown /v1 path: 404; known path with another method: 405 with Allow (RFC 9110).
  const templates = ops.map((o) => ({
    re: new RegExp(`^${o.path.replace(/\{\w+\}/g, "[^/]+")}$`),
    method: o.method.toUpperCase(),
  }));
  app.all("/v1/*", (c: Context) => {
    const requestId = (c.get("requestId") as string | undefined) ?? "unknown";
    const allowed = [...new Set(templates.filter((t) => t.re.test(c.req.path)).map((t) => t.method))];
    if (allowed.length) {
      // HEAD is not advertised: it is not part of the documented contract
      return problemResponse(
        new ApiProblem(405, "method_not_allowed", `use ${allowed.join(", ")}`),
        requestId,
        c.req.path,
        { allow: allowed.join(", ") },
      );
    }
    return problemResponse(new ApiProblem(404, "not_found", "no such resource"), requestId, c.req.path);
  });
}
