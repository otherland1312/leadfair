// Core API (SPEC-06, SPEC-20). Every request: request id + trace id -> authenticate (API key or
// AuthProvider) -> principal with tenant -> policy check -> tenant-scoped transaction. This file holds the
// middleware and the shared helpers; the feature routes are listed in routes.ts.
import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { bodyLimit } from "hono/body-limit";
import { secureHeaders } from "hono/secure-headers";
import type { z } from "zod";
import { DbUnavailableError, TenantBusyError, type Db } from "@leadfair/db";
import type { Extractor } from "@leadfair/extraction";
import type { JobRunner } from "@leadfair/jobs";
import { can, type Action } from "@leadfair/policy";
import { authenticate, INPROCESS_PRINCIPAL, type Principal } from "./auth/principal.ts";
import type { AuthProvider, DevAuthProvider } from "./auth/providers.ts";
import { registerBrandAssets } from "./branding/assets.ts";
import { BODY_LIMIT_LOGO, registerBrandFiles } from "./branding/routes.ts";
import type { Edition } from "./config/index.ts";
import { serviceDefaults, type ServiceConfig } from "./config/service.ts";
import type { CrmResolver } from "./crm/resolver.ts";
import { fail, type App, type Ctx, type Env, type RouteHelpers } from "./http/index.ts";
import { RateLimiter } from "./http/ratelimit.ts";
import type { ServerKeys } from "./keys.ts";
import { BODY_LIMIT_DEFAULT, BODY_LIMIT_IMAGE } from "./leads/image.ts";
import { als, log, traceIdFrom } from "./obs/log.ts";
import { BODY_LIMIT_PHOTO, registerPhotoFiles } from "./photos/routes.ts";
import type { PhotoSourceResolver } from "./photos/source.ts";
import { RulePromiseProposer, type PromiseProposer } from "./routing/team-comms.ts";
import { registerRoutes } from "./routes.ts";
import type { TeamsRouteOptions } from "./teams/routes.ts";
import type { V1Options } from "./v1/index.ts";

export type { Env } from "./http/index.ts";

export interface AppDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  extractor: Extractor;
  auth: AuthProvider[];
  /** set only in AUTH_MODE=dev: enables POST /api/dev/login */
  devAuth?: DevAuthProvider;
  /** issuer used for members added by email (dev) */
  memberIssuer?: string;
  mode: Record<string, string>;
  /** the server key hierarchy (keys.ts) */
  keys: ServerKeys;
  /** selfhosted (default) or hosted: billing, passes and seats exist only in the hosted edition */
  edition?: Edition;
  /** false: no console and no redirect from / (tests) */
  serveWeb?: boolean;
  // @relation(REQ-NF-004, scope=range_start)
  /** total latency budget of POST /api/extract in ms (authoritative 8 s minus margin) */
  extractBudgetMs?: number;
  // @relation(REQ-NF-004, scope=range_end)
  /** POST /api/extract rate limits per minute */
  extractRate?: { perPrincipalPerMin: number; perTenantPerMin: number };
  /** exports (csv, xlsx, vcf) and audit chain verification per principal and tenant */
  exportRate?: { perPrincipalPerMin: number; perTenantPerMin: number };
  verifyRate?: { perPrincipalPerMin: number; perTenantPerMin: number };
  /** readiness check on its own tiny pool (GET /api/ready); liveness never touches the DB */
  ready?: () => Promise<void>;
  /** max image-only leads waiting for backfill extraction per tenant */
  backfillCap?: number;
  /** billing, follow-up mail, console (defaults: no Stripe, memory mail) */
  service?: Partial<ServiceConfig>;
  /** promises in a call note, proposed as tasks (default: rule-based) */
  promises?: PromiseProposer;
  /** public API /v1: OAuth issuer, webhook egress policy, rate limits */
  v1?: V1Options;
  /** connector photo sources per workspace (none until Microsoft 365 / Google Workspace is connected) */
  photoSources?: PhotoSourceResolver;
  /** Teams channel egress / clock seams (default: Workflows allow-list from the environment) */
  teams?: TeamsRouteOptions;
}

/** link tokens and the mail-events secret never reach a log line */
export const safePath = (p: string) =>
  p.replace(/^\/(doi|u)\/[^/]+/, "/$1/<token>").replace(/^\/mail\/events\/([^/]+)\/[^/]+/, "/mail/events/$1/<secret>");

/** Retry-After in whole seconds, uniform in [lo, hi] */
export const retryAfterSec = (lo: number, hi: number) => lo + Math.floor(Math.random() * (hi - lo + 1));

/** The helpers every route module gets (http/index.ts RouteHelpers). */
export function routeHelpers(): RouteHelpers {
  const principal = (c: Ctx): Principal => {
    const p = c.get("principal");
    if (!p)
      fail(
        c.get("identity") ? 403 : 401,
        c.get("identity") ? "no workspace selected (X-Tenant-Id) or no membership" : "authentication required",
      );
    return p;
  };
  // @relation(REQ-F-097, scope=range_start)
  /** policy gate */
  const need = (c: Ctx, action: Action, resource: { eventId?: string } = {}): Principal => {
    const p = principal(c);
    const d = can(p, action, resource);
    if (!d.allow) fail(403, d.reason === "mfa_required" ? "mfa_required" : "forbidden", { action, reason: d.reason });
    return p;
  };
  // @relation(REQ-F-097, scope=range_end)
  const body = async <T extends z.ZodType>(c: Ctx, schema: T): Promise<z.infer<T>> => {
    const raw = await c.req.json().catch(() => fail(400, "body must be JSON"));
    const r = schema.safeParse(raw);
    if (!r.success) fail(400, "invalid body", { issues: r.error.issues });
    return r.data as z.infer<T>;
  };
  const ctxOf = (c: Ctx, p: Principal) => ({ tenantId: p.tenantId, actor: p.actor, requestId: c.get("requestId") });
  return { need, body, ctxOf, fail };
}

export function createApp(deps: AppDeps) {
  const { db } = deps;
  const app: App = new Hono<Env>();
  const edition = deps.edition ?? "selfhosted";
  const hashSecret = deps.keys.hashSecret;
  const service = serviceDefaults({
    ...deps.service,
    edition,
    serveConsole: deps.serveWeb !== false && (deps.service?.serveConsole ?? true),
  });
  const rates = {
    extract: new RateLimiter(deps.extractRate ?? { perPrincipalPerMin: 120, perTenantPerMin: 1200 }),
    export: new RateLimiter(deps.exportRate ?? { perPrincipalPerMin: 20, perTenantPerMin: 60 }),
    verify: new RateLimiter(deps.verifyRate ?? { perPrincipalPerMin: 10, perTenantPerMin: 30 }),
  };
  const limit = (c: Ctx, r: RateLimiter, p: Principal) => {
    const sec = r.take(p.tenantId, p.ref);
    if (sec) {
      c.header("retry-after", String(sec));
      fail(429, "rate limited", { retryAfterSec: sec });
    }
  };

  // ---------- request context, structured access log ----------
  app.use("*", async (c, next) => {
    const inbound = c.req.header("x-request-id");
    const requestId = inbound && /^[\w-]{8,64}$/.test(inbound) ? inbound : randomUUID();
    const traceId = traceIdFrom(c.req.header("traceparent"));
    c.set("requestId", requestId);
    c.set("traceId", traceId);
    const store = { requestId, traceId } as { requestId: string; traceId: string; tenantId?: string };
    const t0 = performance.now();
    await als.run(store, async () => {
      await next();
      c.header("x-request-id", requestId);
      if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/v1/")) {
        log(c.res.status >= 500 ? "error" : "info", "request", {
          method: c.req.method,
          route: c.req.routePath,
          status: c.res.status,
          ms: Math.round(performance.now() - t0),
        });
      }
    });
  });

  // ---------- request body caps, enforced while reading, before JSON parsing ----------
  app.use("/api/*", async (c, next) => {
    // card images, and follow-up attachments (decoded cap 2 MB, enforced in the route)
    const big =
      (c.req.method === "POST" && c.req.path === "/api/extract") ||
      (c.req.method === "PUT" && c.req.path.startsWith("/api/leads/")) ||
      (c.req.method === "POST" && c.req.path === "/api/email-assets");
    // customer logo uploads (light + dark, each with its PNG raster, 512 KB per file)
    const logo = c.req.method === "POST" && /^\/api\/(events\/[^/]+\/)?branding\/logo$/.test(c.req.path);
    // profile photo uploads (a PNG of at most 3 MB as base64)
    const photo = c.req.method === "PUT" && /^\/api\/(me|members\/[^/]+)\/photo$/.test(c.req.path);
    return bodyLimit({
      maxSize: photo ? BODY_LIMIT_PHOTO : logo ? BODY_LIMIT_LOGO : big ? BODY_LIMIT_IMAGE : BODY_LIMIT_DEFAULT,
      onError: (cc) => cc.json({ error: "payload too large" }, 413),
    })(c, next);
  });

  app.onError((e, c) => {
    if (e instanceof HTTPException) return e.getResponse();
    // pool exhausted or server full: a bounded wait ran out. Transient, so 503, not 500. The reason
    // stays in the log; Retry-After is jittered so refused clients do not all come back at once.
    if (e instanceof DbUnavailableError) {
      log("warn", "database unavailable", { reason: e.reason, err: e.message, path: safePath(c.req.path) });
      c.header("retry-after", String(retryAfterSec(2, 5)));
      return c.json({ error: "service busy, retry later", requestId: c.get("requestId") }, 503);
    }
    // this tenant already holds its share of the pool: only it is slowed down
    if (e instanceof TenantBusyError) {
      log("warn", "tenant over its database share", {
        err: e.message,
        path: safePath(c.req.path),
        tenantId: c.get("principal")?.tenantId,
      });
      c.header("retry-after", String(retryAfterSec(1, 4)));
      return c.json(
        { error: "too many concurrent requests for this workspace, retry later", requestId: c.get("requestId") },
        429,
      );
    }
    log("error", "unhandled error", {
      err: (e as Error).message,
      stack: (e as Error).stack?.split("\n").slice(0, 4).join(" | "),
    });
    return c.json({ error: "internal error", requestId: c.get("requestId") }, 500);
  });

  // ---------- authentication ----------
  app.use("/api/*", async (c, next) => {
    // a /v1 console bridge called this route in-process for an OAuth access token
    const inproc = (c.env as Record<symbol, Principal | undefined> | undefined)?.[INPROCESS_PRINCIPAL];
    if (inproc) {
      c.set("principal", inproc);
      const s = als.getStore();
      if (s) s.tenantId = inproc.tenantId;
      return next();
    }
    const r = await authenticate(db, deps.auth, c.req.header("authorization"), c.req.header("x-tenant-id"));
    if (r.kind === "invalid") return c.json({ error: "invalid credentials" }, 401);
    if (r.kind === "forbidden_tenant") return c.json({ error: "no membership in that workspace" }, 403);
    if (r.kind === "identity") {
      c.set("identity", r.identity);
      c.set("memberships", r.memberships);
    }
    if (r.kind === "principal") {
      c.set("principal", r.principal);
      if (r.identity) c.set("identity", r.identity);
      if (r.memberships) c.set("memberships", r.memberships);
      const s = als.getStore();
      if (s) s.tenantId = r.principal.tenantId;
    }
    await next();
  });

  // ---------- security headers of every API response ----------
  // HSTS is left to the TLS proxy (deploy/); the console sets its own CSP (http/console.ts)
  app.use(
    "/api/*",
    secureHeaders({
      strictTransportSecurity: false,
      xFrameOptions: "DENY",
      referrerPolicy: "no-referrer",
      crossOriginResourcePolicy: false,
      crossOriginOpenerPolicy: false,
      originAgentCluster: false,
      xDnsPrefetchControl: false,
      xDownloadOptions: false,
      xPermittedCrossDomainPolicies: false,
      xXssProtection: false,
    }),
  );

  // ---------- public ----------
  // logo files for e-mails (branding/assets.ts): static, no access log line, no per-recipient URL
  registerBrandAssets(app);
  // customer logo files (tenant-scoped, content-addressed, public, immutable)
  registerBrandFiles(app, db);
  // member photos (signed, short-lived URLs handed to members of the same workspace only)
  registerPhotoFiles(app, db, hashSecret);
  // liveness answers without the database (a busy pool must not get the process restarted);
  // readiness checks the database through its own 1-connection pool (deps.ready), not the app pool.
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.get("/api/ready", async (c) => {
    try {
      await (deps.ready ?? (() => Promise.resolve()))();
      return c.json({ ok: true });
    } catch {
      c.header("retry-after", String(retryAfterSec(2, 5)));
      return c.json({ ok: false }, 503);
    }
  });

  const v1 = registerRoutes(
    app,
    {
      db,
      jobs: deps.jobs,
      crm: deps.crm,
      extractor: deps.extractor,
      auth: deps.auth,
      ...(deps.devAuth ? { devAuth: deps.devAuth } : {}),
      ...(deps.memberIssuer ? { memberIssuer: deps.memberIssuer } : {}),
      mode: deps.mode,
      keys: deps.keys,
      hashSecret,
      edition,
      service,
      promises: deps.promises ?? new RulePromiseProposer(),
      ...(deps.photoSources ? { photoSources: deps.photoSources } : {}),
      ...(deps.teams ? { teams: deps.teams } : {}),
      ...(deps.v1 ? { v1: deps.v1 } : {}),
      ...(deps.extractBudgetMs !== undefined ? { extractBudgetMs: deps.extractBudgetMs } : {}),
      ...(deps.backfillCap !== undefined ? { backfillCap: deps.backfillCap } : {}),
      rates,
      limit,
    },
    routeHelpers(),
  );

  // the console is the only web UI the server ships
  if (deps.serveWeb !== false) app.get("/", (c) => c.redirect("/console/"));
  return Object.assign(app, { v1 });
}
