// OpenAPI 3.1 document of the public API, generated from the operation registry and the domain Zod
// schemas (ADR-001: one contract source). JSON Schema 2020-12 is OpenAPI 3.1's schema dialect, so
// the Zod output is used as is (minus `$schema`), named schemas become components.
import { z } from "zod";
import { API_KEY_SCOPES } from "@leadfair/policy";
import * as api from "@leadfair/domain/api";
import type { AnyOp } from "./registry.ts";
import { ConsoleResult } from "./console-result.ts";

/** Named component schemas: request bodies are generated as input, everything else as output. */
const INPUT_COMPONENTS: Record<string, z.ZodType> = {
  EventCreate: api.EventCreate,
  LeadCreate: api.LeadCreate,
  LeadPatch: api.LeadPatch,
  ExportCreate: api.ExportCreate,
  WebhookCreate: api.WebhookCreate,
  WebhookUpdate: api.WebhookUpdate,
  WebhookRotate: api.WebhookRotate,
};
const OUTPUT_COMPONENTS: Record<string, z.ZodType> = {
  Problem: api.Problem,
  Event: api.EventResource,
  Questionnaire: api.QuestionnaireResource,
  Lead: api.LeadResource,
  LeadUpdateResult: api.LeadUpdateResult,
  LeadSync: api.LeadSyncResource,
  Consent: api.ConsentResource,
  Export: api.ExportResource,
  Webhook: api.WebhookSubscription,
  WebhookCreated: api.WebhookCreated,
  WebhookSecret: api.WebhookSecret,
  WebhookDelivery: api.WebhookDelivery,
  WebhookDeliveryDetail: api.WebhookDeliveryDetail,
  OAuthToken: api.OAuthTokenResponse,
  EventPage: api.EventPage,
  QuestionnairePage: api.QuestionnairePage,
  LeadPage: api.LeadPage,
  ExportPage: api.ExportPage,
  WebhookPage: api.WebhookPage,
  WebhookDeliveryPage: api.WebhookDeliveryPage,
  OAuthError: api.OAuthError,
  ConsoleResult,
  ...Object.fromEntries(Object.entries(api.WEBHOOK_EVENT_SCHEMAS).map(([t, s]) => [eventSchemaName(t), s])),
};

function eventSchemaName(type: string) {
  return `${type
    .split(/[._]/)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join("")}Event`;
}

type Json = Record<string, unknown>;

/** Clean a generated schema: drop `$schema`/`$id`; date/date-time keep `format` (the regex is Zod's check). */
function clean(s: unknown): unknown {
  if (Array.isArray(s)) return s.map(clean);
  if (!s || typeof s !== "object") return s;
  const o = { ...(s as Json) };
  delete o.$schema;
  delete o.$id;
  if (o.format === "date-time" || o.format === "date") delete o.pattern;
  // Zod writes z.number().int() bounds as the JS safe-integer range: not a real limit, leave it out
  if (o.maximum === Number.MAX_SAFE_INTEGER) delete o.maximum;
  if (o.minimum === Number.MIN_SAFE_INTEGER) delete o.minimum;
  for (const [k, v] of Object.entries(o)) o[k] = clean(v);
  return o;
}

function registryFor(entries: Record<string, z.ZodType>) {
  const reg = z.registry<{ id: string }>();
  for (const [id, s] of Object.entries(entries)) reg.add(s, { id });
  return reg;
}

const uri = (id: string) => `#/components/schemas/${id}`;
/** single-schema generation puts named schemas in $defs: point those refs at components instead */
const refRewrite = (ctx: { jsonSchema: Record<string, unknown> }) => {
  const r = ctx.jsonSchema.$ref;
  if (typeof r === "string" && r.startsWith("#/$defs/")) ctx.jsonSchema.$ref = uri(r.slice("#/$defs/".length));
};

export class SchemaBook {
  private inputs = registryFor(INPUT_COMPONENTS);
  private outputs = registryFor(OUTPUT_COMPONENTS);
  readonly components: Record<string, unknown>;
  constructor() {
    const gen = (reg: ReturnType<typeof registryFor>, io: "input" | "output") =>
      (
        z.toJSONSchema(reg, { target: "draft-2020-12", io, uri, unrepresentable: "any" }) as {
          schemas: Record<string, unknown>;
        }
      ).schemas;
    const out = gen(this.outputs, "output");
    const inp = gen(this.inputs, "input");
    this.components = clean(
      Object.fromEntries(Object.entries({ ...out, ...inp }).sort(([a], [b]) => a.localeCompare(b))),
    ) as Record<string, unknown>;
  }
  /** a schema for an operation: a $ref when it is a named component, else inline */
  ref(s: z.ZodType, io: "input" | "output"): unknown {
    const reg = io === "input" ? this.inputs : this.outputs;
    const named = reg.get(s)?.id;
    if (named) return { $ref: uri(named) };
    const other = (io === "input" ? this.outputs : this.inputs).get(s)?.id;
    if (other) return { $ref: uri(other) };
    const j = z.toJSONSchema(s, {
      target: "draft-2020-12",
      io,
      metadata: io === "input" ? this.inputs : this.outputs,
      unrepresentable: "any",
      override: refRewrite,
    }) as Record<string, unknown>;
    delete j.$defs; // every $defs entry is a named component (refs rewritten above)
    return clean(j);
  }
}

const HEADER_DOCS: Record<string, { description: string; schema: Json }> = {
  ETag: { description: "content version of the resource; send it back in If-Match", schema: { type: "string" } },
  Location: { description: "URL of the created resource", schema: { type: "string" } },
  "Retry-After": { description: "seconds to wait before the next request", schema: { type: "integer" } },
  "RateLimit-Limit": {
    description: "requests allowed in a burst (token bucket capacity)",
    schema: { type: "integer" },
  },
  "RateLimit-Remaining": { description: "requests left in the current burst", schema: { type: "integer" } },
  "RateLimit-Reset": { description: "seconds until the bucket is full again", schema: { type: "integer" } },
  "RateLimit-Policy": {
    description: "the policy: burst capacity and refill window in seconds",
    schema: { type: "string" },
  },
  "Idempotent-Replayed": {
    description: "true when the response replays an earlier request with the same Idempotency-Key",
    schema: { type: "string" },
  },
  "Content-Disposition": { description: "attachment file name", schema: { type: "string" } },
};
const RATE_HEADERS = ["RateLimit-Limit", "RateLimit-Remaining", "RateLimit-Reset", "RateLimit-Policy"];

const problemContent = { "application/problem+json": { schema: { $ref: uri("Problem") } } };

function parametersOf(op: AnyOp, book: SchemaBook) {
  const out: Json[] = [];
  const fromObject = (obj: z.ZodObject | undefined, where: "path" | "query") => {
    if (!obj) return;
    const json = clean(z.toJSONSchema(obj, { target: "draft-2020-12", io: "input", unrepresentable: "any" })) as {
      properties?: Record<string, Json>;
      required?: string[];
    };
    for (const [name, schema] of Object.entries(json.properties ?? {})) {
      const description = schema.description as string | undefined;
      delete schema.description;
      out.push({
        name,
        in: where,
        required: where === "path" || (json.required ?? []).includes(name),
        ...(description ? { description } : {}),
        schema,
      });
    }
  };
  fromObject(op.params, "path");
  fromObject(op.query, "query");
  for (const h of op.headers ?? [])
    out.push({
      name: h.name,
      in: "header",
      required: h.required,
      description: h.description,
      schema: book.ref(h.schema, "input"),
    });
  return out;
}

export function buildOpenApi(ops: readonly AnyOp[], opts: { version: string; serverUrl?: string }) {
  const book = new SchemaBook();
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of [...ops].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))) {
    const responses: Record<string, unknown> = {};
    const all: Record<
      number,
      {
        description: string;
        schema?: z.ZodType;
        contentType?: string;
        contentTypes?: readonly string[];
        headers?: readonly string[];
      }
    > = { ...op.responses };
    if (op.params || op.query || op.body || op.headers?.length)
      all[400] ??= { description: "invalid parameters or body" };
    // decodeCursor: a well-formed but foreign, tampered or stale cursor is 422 invalid_cursor
    if (op.query && "cursor" in ((op.query as { shape?: Record<string, unknown> }).shape ?? {}))
      all[422] ??= { description: "the cursor is not valid for this list (or for these filters)" };
    if (op.action || op.security) {
      all[401] ??= { description: "missing or invalid credentials" };
      all[403] ??= { description: "the credentials lack the required scope or role" };
      all[429] ??= {
        description: "rate limit exceeded, or the workspace holds its share of database connections",
        headers: ["Retry-After", ...RATE_HEADERS],
      };
    }
    if (op.body && op.errorFormat !== "oauth") {
      all[415] ??= { description: "unsupported content type" };
      all[422] ??= { description: "the body breaks a rule beyond its schema (e.g. a string with U+0000)" };
    }
    // the 1 MB body cap answers before the operation runs
    if (op.body)
      all[413] ??= { description: `request body larger than ${(op.maxBody ?? 1024 * 1024) / (1024 * 1024)} MB` };
    all[500] ??= { description: "internal error" };
    // connection budget: a bounded pool wait ran out; transient
    all[503] ??= { description: "service busy, retry later", headers: ["Retry-After"] };
    for (const [status, r] of Object.entries(all).sort(([a], [b]) => Number(a) - Number(b))) {
      const code = Number(status);
      const ct = r.contentType ?? (code >= 400 ? "application/problem+json" : "application/json");
      const headers = [...(r.headers ?? []), ...(op.action && code < 500 && code !== 401 ? RATE_HEADERS : [])].filter(
        (h, i, a) => a.indexOf(h) === i,
      );
      responses[status] = {
        description: r.description,
        ...(headers.length
          ? { headers: Object.fromEntries(headers.map((h) => [h, { $ref: `#/components/headers/${h}` }])) }
          : {}),
        ...(r.contentTypes
          ? {
              content: Object.fromEntries(
                r.contentTypes.map((t) => [t, { schema: { type: "string", format: "binary" } }]),
              ),
            }
          : code >= 400 && !r.schema
            ? { content: problemContent }
            : r.schema || r.contentType
              ? {
                  content: {
                    [ct]: { schema: r.schema ? book.ref(r.schema, "output") : { type: "string", format: "binary" } },
                  },
                }
              : {}),
        ...(op.links?.[code] ? { links: op.links[code] } : {}),
      };
    }
    const operation: Json = {
      operationId: op.operationId,
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      tags: op.tags,
      ...(op.action
        ? { security: [{ apiKey: [] }, { oauth2: [op.action] }], "x-required-scope": op.action }
        : op.security
          ? { security: [{ apiKey: [] }], "x-required-auth": "a signed-in user (no workspace scope)" }
          : { security: [] }),
      ...(op.alsoRequires?.length ? { "x-also-required-scopes": op.alsoRequires } : {}),
      ...(op.alternatives?.length ? { "x-alternative-scopes": op.alternatives } : {}),
      ...(op.consoleRoute ? { "x-console-route": op.consoleRoute } : {}),
      parameters: parametersOf(op, book),
      ...(op.body
        ? {
            requestBody: {
              required: !op.body.safeParse(undefined).success && !op.body.safeParse({}).success,
              content: { [op.bodyContentType ?? "application/json"]: { schema: book.ref(op.body, "input") } },
            },
          }
        : {}),
      responses,
    };
    (paths[op.path] ??= {})[op.method] = operation;
  }

  const webhooks: Record<string, unknown> = {};
  for (const type of api.WEBHOOK_EVENT_TYPES) {
    webhooks[type] = {
      post: {
        operationId: `webhook_${type.replace(/\W/g, "_")}`,
        summary: `${type} (outbound)`,
        description:
          "Sent to every active subscription for this event type. Verify `webhook-signature` (HMAC-SHA256, Standard Webhooks) before you trust the body; deduplicate by `webhook-id` (at-least-once delivery). Answer 2xx within 10 s; anything else is retried with exponential backoff and jitter for up to 24 h, then dead-lettered. 410 disables the subscription.",
        parameters: [
          {
            name: "webhook-id",
            in: "header",
            required: true,
            description: "event id: the same on every retry and redelivery",
            schema: { type: "string", format: "uuid" },
          },
          {
            name: "webhook-timestamp",
            in: "header",
            required: true,
            description: "unix seconds of this attempt (reject when off by more than 5 minutes)",
            schema: { type: "string" },
          },
          {
            name: "webhook-signature",
            in: "header",
            required: true,
            description: "space-separated `v1,<base64>` signatures, one per active secret",
            schema: { type: "string" },
          },
        ],
        requestBody: {
          required: true,
          content: { "application/json": { schema: { $ref: uri(eventSchemaName(type)) } } },
        },
        responses: { "2XX": { description: "accepted" }, "410": { description: "gone: the subscription is disabled" } },
      },
    };
  }

  return {
    openapi: "3.1.0",
    jsonSchemaDialect: "https://json-schema.org/draft/2020-12/schema",
    info: {
      title: "LeadFair public API",
      version: opts.version,
      description:
        "Trade-show lead capture: events, questionnaires, leads (with consent and CRM sync state), exports and outbound webhooks. Authentication: a tenant API key (`Authorization: Bearer lfk_...`) or an OAuth 2.1 client-credentials access token issued for that key. Errors are RFC 9457 problem details. Lists use opaque cursors. Creates take an `Idempotency-Key`; lead updates need `If-Match` with the lead's ETag.",
    },
    servers: [{ url: opts.serverUrl ?? "/" }],
    tags: [
      { name: "events", description: "trade-show events" },
      { name: "questionnaires", description: "questionnaire definitions (read)" },
      { name: "leads", description: "captured leads, consent and CRM sync state" },
      { name: "exports", description: "CSV / Excel / vCard exports (asynchronous)" },
      { name: "webhooks", description: "outbound webhook subscriptions and their delivery log" },
      { name: "auth", description: "OAuth 2.1 client credentials" },
      { name: "imports", description: "organiser lead-list imports" },
      { name: "review", description: "review queues, same-person decisions and CRM errors" },
      { name: "routing", description: "owner routing rules" },
      { name: "integrations", description: "CRM connection and field mapping" },
      { name: "members", description: "team, invites, join QR, devices, sign-up and sessions" },
      { name: "billing", description: "passes, pools, seats and the billing portal (hosted edition only)" },
      {
        name: "privacy",
        description: "consent texts, sending domain, double opt-in, retention, data-subject requests",
      },
      { name: "branding", description: "the customer's logo and accent colour" },
      { name: "meta", description: "this document and the docs" },
    ],
    paths,
    webhooks,
    components: {
      schemas: book.components,
      headers: HEADER_DOCS,
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description: "tenant API key `lfk_<id>_<secret>` or an access token from /v1/oauth/token",
        },
        oauth2: {
          type: "oauth2",
          description:
            "client credentials: client_id = API key id, client_secret = the API key; scopes are a subset of the key's scopes",
          flows: {
            clientCredentials: {
              tokenUrl: "/v1/oauth/token",
              scopes: Object.fromEntries(API_KEY_SCOPES.map((s) => [s, s])),
            },
          },
        },
      },
    },
  };
}
