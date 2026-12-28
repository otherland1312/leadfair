// Public REST API `/v1` (SPEC-17) and outbound webhooks management (SPEC-18). Separate from the
// internal `/api` routes: own auth (API keys, OAuth 2.1 client credentials, user tokens), per-key
// token-bucket rate limits with headers, RFC 9457 problem+json errors, generated OpenAPI 3.1.
import type { Edition } from "../config/index.ts";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import type { Db } from "@leadfair/db";
import { egressFetch, type EgressFetch, type EgressPolicy } from "@leadfair/egress";
import type { JobRunner } from "@leadfair/jobs";
import { API_KEY_SCOPES } from "@leadfair/policy";
import * as api from "@leadfair/domain/api";
import type { Principal } from "../auth/principal.ts";
import type { AuthProvider } from "../auth/providers.ts";
import type { Keyring } from "../crm/secrets.ts";
import { als } from "../obs/log.ts";
import { WebhookDeliverer, webhookEgressFromEnv } from "../webhooks/deliver.ts";
import { authenticateClient, authenticateV1, OAuthIssuer } from "./auth.ts";
import { renderDocs } from "./docs.ts";
import { eventOps } from "./events.ts";
import { exportOps } from "./exports.ts";
import { leadOps } from "./leads.ts";
import { buildOpenApi } from "./openapi.ts";
import { ApiProblem, problem, problemResponse } from "./problem.ts";
import { DEFAULT_LIMITS, limitsFromEnv, rateHeaders, type RateLimits } from "./ratelimit.ts";
import { TokenBuckets } from "../http/ratelimit.ts";
import { defineOp, mountOps, type AnyOp } from "./registry.ts";
import type { V1Deps } from "./shared.ts";
import { webhookOps } from "./webhooks.ts";
import { BODY_LIMIT_ASSET, consoleOps } from "./console.ts";
import { BODY_LIMIT_LOGO } from "../branding/routes.ts";
import type { App } from "../http/index.ts";

export const API_VERSION = "1.0.0";
export const BODY_LIMIT_V1 = 1024 * 1024;

export interface V1Options {
  oauth?: OAuthIssuer;
  egress?: EgressPolicy;
  limits?: RateLimits;
  /** clock of the rate limiter (tests) */
  now?: () => number;
  /** fetch of the endpoint verification (default: egress-guarded with `egress`; tests: the webhook seam) */
  verifyFetch?: EgressFetch;
}

export interface V1Wiring {
  db: Db;
  jobs: JobRunner;
  keyring: Keyring;
  auth: AuthProvider[];
  options?: V1Options;
  /** default: every operation (billing included) */
  edition?: Edition;
}

const TokenRequest = z.object({
  grant_type: z.string().max(100).optional(),
  scope: z.string().max(4000).optional(),
  client_id: z.string().max(200).optional(),
  client_secret: z.string().max(500).optional(),
});

const oauthError = (status: number, error: string, description: string, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache", ...extra },
  });

/** All /v1 operations, in registry form (also used to build the OpenAPI document offline). */
export function v1Operations(d: V1Deps, extra: { tokenOp: AnyOp; spec: () => unknown }): AnyOp[] {
  const meta: AnyOp[] = [
    defineOp({
      method: "get",
      path: "/v1/openapi.json",
      operationId: "getOpenApi",
      summary: "This OpenAPI 3.1 document",
      tags: ["meta"],
      responses: { 200: { description: "the document", contentType: "application/json" } },
      async handler() {
        return new Response(JSON.stringify(extra.spec()), {
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
        });
      },
    }),
    defineOp({
      method: "get",
      path: "/v1/docs",
      operationId: "getDocs",
      summary: "Human-readable API reference (static HTML generated from the document)",
      tags: ["meta"],
      responses: { 200: { description: "HTML", contentType: "text/html" } },
      async handler() {
        return new Response(renderDocs(extra.spec() as never), {
          status: 200,
          headers: {
            "content-type": "text/html; charset=utf-8",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
            "x-content-type-options": "nosniff",
            "cache-control": "public, max-age=300",
          },
        });
      },
    }),
    extra.tokenOp,
  ];
  return [...meta, ...eventOps(d), ...leadOps(d), ...exportOps(d), ...webhookOps(d), ...consoleOps(d)];
}

/** The token endpoint's definition; `run` is the live handler (offline builds pass a stub). */
export function tokenOperation(run: (c: Context, body: z.infer<typeof TokenRequest>) => Promise<Response>): AnyOp {
  return defineOp({
    method: "post",
    path: "/v1/oauth/token",
    operationId: "issueToken",
    summary: "OAuth 2.1 token endpoint (client credentials)",
    description:
      "grant_type=client_credentials. Client authentication: HTTP Basic (client_secret_basic) or client_id + client_secret in the form (client_secret_post). The client is an API key: client_id = the key id, client_secret = the key. `scope` (space separated) narrows the token to a subset of the key's scopes. Tokens last 1 h and stop working when the key is revoked.",
    tags: ["auth"],
    body: TokenRequest,
    bodyContentType: "application/x-www-form-urlencoded",
    ownRateLimit: true,
    errorFormat: "oauth",
    responses: {
      200: { description: "access token", schema: api.OAuthTokenResponse },
      400: {
        description:
          "invalid_request (also for a malformed form or content type), unsupported_grant_type or invalid_scope",
        schema: api.OAuthError,
        contentType: "application/json",
      },
      500: { description: "server_error", schema: api.OAuthError, contentType: "application/json" },
      401: { description: "invalid_client", schema: api.OAuthError, contentType: "application/json" },
      429: {
        description: "too many token requests",
        schema: api.OAuthError,
        contentType: "application/json",
        headers: ["Retry-After"],
      },
    },
    handler: ({ c, body }) => run(c, body),
  });
}

export function registerV1(app: App, w: V1Wiring) {
  const production = process.env.NODE_ENV === "production";
  // the OAuth metadata and the document's links must not come from a client's Host header
  if (production && !process.env.PUBLIC_API_URL) throw new Error("PUBLIC_API_URL is required in production");
  const o = w.options ?? {};
  const oauth = o.oauth ?? OAuthIssuer.fromEnv();
  const egress = o.egress ?? webhookEgressFromEnv();
  const limits =
    o.limits ?? (process.env.API_RATE_PER_SEC || process.env.API_RATE_BURST ? limitsFromEnv() : DEFAULT_LIMITS);
  const buckets = new TokenBuckets(o.now ?? Date.now);
  // token-endpoint buckets live apart (a flood of client ids cannot evict real clients' limits)
  const tokenBuckets = new TokenBuckets(o.now ?? Date.now, 10_000);
  const deliverer = new WebhookDeliverer({ db: w.db, jobs: w.jobs, keyring: w.keyring, fetch: egressFetch(egress) });
  const deps: V1Deps = {
    app: app as V1Deps["app"],
    db: w.db,
    jobs: w.jobs,
    keyring: w.keyring,
    oauth,
    egress,
    deliverer,
    production,
    ...(w.edition ? { edition: w.edition } : {}),
    ...(o.verifyFetch ? { verifyFetch: o.verifyFetch } : {}),
  };

  const rateLimit = (p: Principal) => {
    const key = buckets.take(`k:${p.tenantId}:${p.ref}`, limits.perKey);
    const tenant = key.allowed ? buckets.take(`t:${p.tenantId}`, limits.perTenant) : null;
    const headers = rateHeaders(key, limits.perKey);
    if (!key.allowed)
      problem(
        429,
        "rate_limited",
        `more than ${limits.perKey.ratePerSec} requests per second (burst ${limits.perKey.capacity}) for this key`,
        { headers },
      );
    if (tenant && !tenant.allowed)
      problem(429, "rate_limited", "the workspace's request rate is exceeded", {
        headers: rateHeaders(tenant, limits.perTenant),
      });
    return headers;
  };

  const authenticate = async (c: Context): Promise<Principal | null> => {
    const r = await authenticateV1(w.db, w.auth, oauth, c.req.header("authorization"), c.req.header("x-tenant-id"));
    if (r.kind === "invalid")
      problem(401, "invalid_token", "the credentials are not valid (unknown, expired or revoked)", {
        headers: { "www-authenticate": 'Bearer realm="leadfair", error="invalid_token"' },
      });
    if (r.kind === "forbidden_tenant") problem(403, "forbidden_tenant", "no membership in that workspace");
    if (r.kind === "identity") problem(403, "no_workspace", "select a workspace with X-Tenant-Id");
    if (r.kind !== "principal") return null;
    const s = als.getStore() as { tenantId?: string } | undefined;
    if (s) s.tenantId = r.principal.tenantId;
    return r.principal;
  };

  const tokenOp = tokenOperation(async (c, body) => {
    const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(c.req.header("authorization") ?? "");
    let clientId = body.client_id;
    let clientSecret = body.client_secret;
    if (basic) {
      if (clientId || clientSecret) return oauthError(400, "invalid_request", "use one client authentication method");
      const dec = Buffer.from(basic[1]!, "base64").toString("utf8");
      const i = dec.indexOf(":");
      if (i < 0)
        return oauthError(401, "invalid_client", "malformed Basic credentials", {
          "www-authenticate": 'Basic realm="leadfair"',
        });
      try {
        clientId = decodeURIComponent(dec.slice(0, i).replace(/\+/g, " "));
        clientSecret = decodeURIComponent(dec.slice(i + 1).replace(/\+/g, " "));
      } catch {
        return oauthError(401, "invalid_client", "malformed Basic credentials", {
          "www-authenticate": 'Basic realm="leadfair"',
        });
      }
    }
    if (!body.grant_type) return oauthError(400, "invalid_request", "grant_type is required");
    if (body.grant_type !== "client_credentials")
      return oauthError(400, "unsupported_grant_type", "only client_credentials is supported");
    if (!clientId || !clientSecret)
      return oauthError(
        401,
        "invalid_client",
        "client authentication is required",
        basic ? { "www-authenticate": 'Basic realm="leadfair"' } : {},
      );
    // a client id is a key id (UUID): anything else is refused before it gets a bucket
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId))
      return oauthError(
        401,
        "invalid_client",
        "unknown client or wrong secret",
        basic ? { "www-authenticate": 'Basic realm="leadfair"' } : {},
      );
    const lim = tokenBuckets.take(`oauth:${clientId.toLowerCase()}`, { capacity: 20, ratePerSec: 2 });
    if (!lim.allowed)
      return oauthError(429, "slow_down", "too many token requests for this client", {
        "retry-after": String(lim.retryAfterSec),
      });
    const client = await authenticateClient(w.db, clientId, clientSecret);
    if (!client)
      return oauthError(
        401,
        "invalid_client",
        "unknown client or wrong secret",
        basic ? { "www-authenticate": 'Basic realm="leadfair"' } : {},
      );
    const requested = body.scope?.split(" ").filter(Boolean) ?? client.scopes;
    if (!requested.length || requested.some((s) => !client.scopes.includes(s)))
      return oauthError(400, "invalid_scope", "scope must be a non-empty subset of the key's scopes");
    const t = await oauth.issue({ keyId: client.keyId, tenantId: client.tenantId, scopes: [...new Set(requested)] });
    return new Response(
      JSON.stringify({
        access_token: t.token,
        token_type: "Bearer",
        expires_in: t.expiresIn,
        scope: [...new Set(requested)].join(" "),
      }),
      {
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" },
      },
    );
  });

  let specCache: unknown = null;
  const spec = () => (specCache ??= buildOpenApi(ops, { version: API_VERSION }));
  const ops = v1Operations(deps, { tokenOp, spec });

  // request body cap before anything parses the body
  app.use("/v1/*", (c, next) => {
    // the console's attachment upload keeps its own cap (2 MB files as base64)
    // logo uploads (light + dark with their PNG rasters, 512 KB per file)
    const logo = c.req.method === "POST" && /^\/v1\/(events\/[^/]+\/)?branding\/logo$/.test(c.req.path);
    const max = logo
      ? BODY_LIMIT_LOGO
      : c.req.method === "POST" && c.req.path === "/v1/email-assets"
        ? BODY_LIMIT_ASSET
        : BODY_LIMIT_V1;
    return bodyLimit({
      maxSize: max,
      onError: (cc) =>
        problemResponse(
          new ApiProblem(413, "payload_too_large", `request bodies are limited to ${max} bytes`),
          (cc.get("requestId") as string) ?? "unknown",
          cc.req.path,
        ),
    })(c, next);
  });
  mountOps(app, ops, { authenticate, rateLimit, production });

  // RFC 8414 authorization server metadata (for OAuth clients and, later, MCP clients)
  app.get("/.well-known/oauth-authorization-server", (c) => {
    const base = (process.env.PUBLIC_API_URL ?? new URL(c.req.url).origin).replace(/\/$/, "");
    c.header("cache-control", "no-store");
    c.header("vary", "Host");
    return c.json({
      issuer: oauth.issuer,
      token_endpoint: `${base}/v1/oauth/token`,
      grant_types_supported: ["client_credentials"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      scopes_supported: [...API_KEY_SCOPES],
      response_types_supported: [],
      service_documentation: `${base}/v1/docs`,
    });
  });
  return { ops, spec, deliverer, oauth, limiterSizes: () => ({ api: buckets.size, token: tokenBuckets.size }) };
}
