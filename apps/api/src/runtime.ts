// Wiring from environment (shared by server, worker and seed). See .env.example.
import pg from "pg";
import { LlmPromiseProposer, RulePromiseProposer, type PromiseProposer } from "./routing/team-comms.ts";
import { Db, POOL_WAIT_MS, requireEnv } from "@leadfair/db";
import { GraphileJobRunner } from "@leadfair/jobs";
import { CardPipeline, MockExtractor, type Extractor } from "@leadfair/extraction";
import { ClaudeCodeProvider } from "@leadfair/llm-gateway/dev";
import {
  AnthropicDirectProvider,
  BedrockEuProvider,
  Gateway,
  LLMError,
  RecordReplayClient,
  type BudgetGuard,
  type CallRecord,
  type LLMClient,
  type LLMProvider,
} from "@leadfair/llm-gateway";
import { DevAuthProvider, ZitadelOidcProvider, type AuthProvider, DEV_ISSUER } from "./auth/providers.ts";
import { builtInConnectors } from "./crm/connectors.ts";
import { CrmResolver } from "./crm/resolver.ts";
import { Keyring } from "./crm/secrets.ts";
import { makeKms, type ServerKeys } from "./keys.ts";
import { log } from "./obs/log.ts";
import { EMAIL_ISSUER } from "./auth/routes.ts";

export const poolWaitMs = (env: NodeJS.ProcessEnv = process.env) => Number(env.PG_POOL_WAIT_MS ?? POOL_WAIT_MS);

export function makeDb(url = requireEnv("DATABASE_URL")) {
  // bounded wait for a free connection (PG_POOL_WAIT_MS); exhaustion -> DbUnavailableError -> 503
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    connectionTimeoutMillis: poolWaitMs(),
    application_name: "leadfair",
  });
  pool.on("error", (e) => log("error", "pg pool error", { err: e.message }));
  pool.on("connect", (cl) => cl.on("error", (e) => log("error", "pg client error", { err: e.message })));
  // one tenant holds at most its fair share of the pool (PG_TENANT_MAX, default 40 %);
  // the job namespace of jobs that SQL enqueues itself (webhook fan-out)
  return new Db(pool, {
    jobNamespace: process.env.JOB_NAMESPACE ?? "lf",
    ...(process.env.PG_TENANT_MAX ? { perTenantMax: Number(process.env.PG_TENANT_MAX) } : {}),
  });
}

/** readiness probe on its own 1-connection pool, so a busy app pool does not fail it (and vice versa). */
export function makeReadiness(url = requireEnv("DATABASE_URL"), waitMs = 2_000) {
  const pool = new pg.Pool({
    connectionString: url,
    max: 1,
    connectionTimeoutMillis: waitMs,
    idleTimeoutMillis: 30_000,
    application_name: "leadfair-ready",
  });
  pool.on("error", (e) => log("warn", "readiness pool error", { err: e.message }));
  return {
    check: async () => void (await pool.query("select 1")),
    end: () => pool.end(),
  };
}

/** Persist one llm_call row per model call (SPEC-26 cost accounting). */
export const llmCallRecorder = (db: Db) => async (r: CallRecord) => {
  if (!r.tenantId) return;
  // every budget guard of this process sees the spend at once, not after its cache expires
  if (r.costUsd) noteBudgetSpend(r.tenantId, r.costUsd);
  try {
    await db.command({ tenantId: r.tenantId, actor: { type: "system", id: "llm-gateway" } }, (tx) =>
      tx.q(
        "insert into llm_call (tenant_id, task, model, route, region, prompt_version, in_tok, out_tok, cached_tok, cache_write_tok, latency_ms, replayed, req_hash, cost_usd, error) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [
          r.tenantId,
          r.task,
          r.model,
          r.route,
          r.region,
          r.promptVersion,
          r.usage.inputTokens,
          r.usage.outputTokens,
          r.usage.cachedTokens,
          r.usage.cacheWriteTokens ?? 0,
          r.latencyMs,
          r.replayed,
          r.requestHash,
          r.costUsd ?? null,
          r.error ?? null,
        ],
      ),
    );
  } catch (e) {
    log("warn", "llm_call not recorded", { err: (e as Error).message });
  }
};

/**
 * One budget cache per process, shared by every PgBudgetGuard (the extraction gateway and the
 * drafts writer each build one); the call recorder adds each call's cost at once.
 */
const budgetCache = new Map<string, { at: number; spent: number; limit: number }>();
const budgetWarned = new Set<string>();
export function noteBudgetSpend(tenantId: string, costUsd: number) {
  const c = budgetCache.get(tenantId);
  if (c && Number.isFinite(costUsd) && costUsd > 0) c.spent += costUsd;
}
/** within this share of the limit the guard reads the month's spend on every check (no cache) */
export const BUDGET_FRESH_FROM = 0.8;

/**
 * Per-tenant monthly LLM budget (SPEC-26): month-to-date list-price cost from llm_call vs
 * tenant.llm_budget_usd_month. Hard stop at 100%, one warning at 80%. Cached briefly per tenant while the spend is
 * far from the limit; from 80 % on every check reads the database (a burst no longer passes the limit by
 * the calls of one cache period; only calls already running when the limit is reached can overshoot it).
 */
export class PgBudgetGuard implements BudgetGuard {
  private db: Db;
  private ttlMs: number;
  private cache = budgetCache;
  private warned = budgetWarned;
  constructor(db: Db, ttlMs = 15_000) {
    this.db = db;
    this.ttlMs = ttlMs;
  }
  async check(tenantId: string) {
    let c = this.cache.get(tenantId);
    if (!c || Date.now() - c.at >= this.ttlMs || c.spent >= BUDGET_FRESH_FROM * c.limit) {
      const r = await this.db.read(tenantId, (q) =>
        q.query(
          "select coalesce(sum(cost_usd), 0)::float as spent, (select llm_budget_usd_month::float from tenant where id = $1) as lim from llm_call where tenant_id = $1 and at >= date_trunc('month', now())",
          [tenantId],
        ),
      );
      c = { at: Date.now(), spent: r.rows[0].spent, limit: r.rows[0].lim ?? 0 };
      this.cache.set(tenantId, c);
    }
    const month = new Date().toISOString().slice(0, 7);
    if (c.spent >= 0.8 * c.limit && !this.warned.has(`${tenantId}:${month}`)) {
      this.warned.add(`${tenantId}:${month}`);
      log("warn", "llm budget 80% reached", { tenantId, spentUsd: c.spent, limitUsd: c.limit });
    }
    if (c.spent >= c.limit) throw new LLMError("budget", "tenant LLM budget used up");
  }
}

/** The live LLM gateway (SPEC-26 routing: Bedrock EU first when enabled; non-EU dev routes behind the guard). */
function liveClient(db: Db, mode: string): LLMClient {
  const onCall = llmCallRecorder(db);
  // Providers (SPEC-26 routing): Bedrock EU (ADR-009) first when enabled; the direct API and the
  // Claude Code CLI (LLM_PROVIDER=claude-code, dev/test only) are non-EU routes behind the guard.
  const providers: LLMProvider[] = [];
  if (process.env.LLM_ENABLE_BEDROCK === "true")
    providers.push(
      new BedrockEuProvider({
        awsRegion: process.env.BEDROCK_REGION ?? "eu-central-1",
        modelForm: process.env.BEDROCK_MODEL_FORM === "eu-profile" ? "eu-profile" : "mantle",
      }),
    );
  if (process.env.LLM_PROVIDER === "claude-code") providers.push(new ClaudeCodeProvider());
  else if (process.env.ANTHROPIC_API_KEY) providers.push(new AnthropicDirectProvider());
  log("info", "llm routes", { mode, routes: providers.map((p) => `${p.route}:${p.region}`) });
  return new Gateway(providers, {
    allowNonEu: process.env.LLM_ALLOW_NON_EU_DEV === "true",
    onCall,
    budget: new PgBudgetGuard(db),
  });
}

export function makeExtractor(db: Db): { extractor: Extractor; mode: string } {
  const mode = process.env.LLM_MODE ?? (process.env.ANTHROPIC_API_KEY ? "live" : "mock");
  // Fixtures and the demo extractor are dev/test only: record writes visitor data to disk,
  // replay and mock serve canned data to real tenants.
  if (mode !== "live" && process.env.NODE_ENV === "production")
    throw new Error(`LLM_MODE=${mode} is refused in production`);
  if (mode === "mock") return { extractor: new MockExtractor(), mode };
  const live = (): LLMClient => liveClient(db, mode);
  const pipe = (client: LLMClient) =>
    new CardPipeline(client, { maxInFlight: Number(process.env.EXTRACT_MAX_INFLIGHT ?? 64) });
  const dir = process.env.LLM_REPLAY_DIR ?? "eval/replay";
  if (mode === "live") return { extractor: pipe(live()), mode };
  if (mode === "record")
    return { extractor: pipe(new RecordReplayClient({ inner: live(), mode: "record", dir })), mode };
  if (mode === "replay")
    return {
      extractor: pipe(new RecordReplayClient({ inner: null, mode: "replay", dir, onCall: llmCallRecorder(db) })),
      mode,
    };
  throw new Error(`LLM_MODE must be mock|live|record|replay, got ${mode}`);
}

// @relation(US-248, scope=range_start)
/** Promises in a call note, proposed as tasks (mock mode: rule-based; else the EU LLM route). */
export function makePromiseProposer(db: Db): PromiseProposer {
  const mode = process.env.LLM_MODE ?? (process.env.ANTHROPIC_API_KEY ? "live" : "mock");
  if (mode === "mock") return new RulePromiseProposer();
  const dir = process.env.LLM_REPLAY_DIR ?? "eval/replay";
  if (mode === "live") return new LlmPromiseProposer(liveClient(db, mode));
  if (mode === "record")
    return new LlmPromiseProposer(new RecordReplayClient({ inner: liveClient(db, mode), mode: "record", dir }));
  return new LlmPromiseProposer(
    new RecordReplayClient({ inner: null, mode: "replay", dir, onCall: llmCallRecorder(db) }),
  );
}
// @relation(US-248, scope=range_end)

export function makeAuth(): { providers: AuthProvider[]; dev?: DevAuthProvider; memberIssuer: string } {
  const mode = process.env.AUTH_MODE ?? "oidc";
  if (mode === "dev") {
    const dev = new DevAuthProvider(requireEnv("DEV_AUTH_SECRET"));
    return { providers: [dev], dev, memberIssuer: DEV_ISSUER };
  }
  if (mode === "oidc") {
    const issuer = requireEnv("OIDC_ISSUER");
    // members added by e-mail are e-mail-link identities (the e-mail link flow issues the link and the
    // session); Zitadel stays the company login. Linking a Zitadel identity to an e-mail identity is open (SSO).
    return {
      providers: [
        new ZitadelOidcProvider({
          issuer,
          audience: process.env.OIDC_AUDIENCE,
          assumeMfa: process.env.OIDC_ASSUME_MFA === "true",
        }),
      ],
      memberIssuer: EMAIL_ISSUER,
    };
  }
  throw new Error(`AUTH_MODE must be dev|oidc, got ${mode}`);
}

export function makeJobsPool(url = requireEnv("DATABASE_JOBS_URL")) {
  // two graphile runners (default pool + webhook pool): workers of both + their listeners
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.JOB_CONCURRENCY ?? 4) + Number(process.env.WEBHOOK_CONCURRENCY ?? 4) + 4,
    connectionTimeoutMillis: poolWaitMs(),
    application_name: "leadfair-jobs",
  });
  pool.on("error", (e) => log("error", "jobs pool error", { err: e.message }));
  pool.on("connect", (cl) => cl.on("error", (e) => log("error", "jobs client error", { err: e.message })));
  return pool;
}

export function makeJobs(pool: pg.Pool, namespace = process.env.JOB_NAMESPACE ?? "lf") {
  return new GraphileJobRunner({
    pool,
    namespace,
    concurrency: Number(process.env.JOB_CONCURRENCY ?? 4),
    pools: { webhooks: Number(process.env.WEBHOOK_CONCURRENCY ?? 4) },
    log: (level, msg, meta) => log(level === "warning" ? "warn" : (level as "info"), msg, meta),
  });
}

/**
 * CRM wiring (SPEC-12). OAuth apps come from env (README "Connect HubSpot / Salesforce"):
 *   HUBSPOT_CLIENT_ID/_SECRET, SALESFORCE_CLIENT_ID/_SECRET, OAUTH_REDIRECT_URI (the dashboard callback page).
 * CRM_FALLBACK: fake (dev default) = demo CRM for tenants without an integration; none (production
 * default) = leads wait for a connection. Tokens are sealed with the tenant key (keys.ts).
 */
export function makeCrm(db: Db, keys: ServerKeys, env: NodeJS.ProcessEnv = process.env) {
  const redirectUri = env.OAUTH_REDIRECT_URI ?? "";
  const app = (id?: string, secret?: string) =>
    id && secret && redirectUri ? { clientId: id, clientSecret: secret, redirectUri } : undefined;
  const fallback = (env.CRM_FALLBACK ?? (env.NODE_ENV === "production" ? "none" : "fake")) as "fake" | "none";
  if (fallback === "fake" && env.NODE_ENV === "production")
    throw new Error("CRM_FALLBACK=fake is not allowed in production");
  // per connector: <KIND>_CLIENT_ID / <KIND>_CLIENT_SECRET (OAuth app), <KIND>_LOGIN_URL (default login host)
  const connectors = Object.fromEntries(
    builtInConnectors()
      .kinds()
      .map((kind) => {
        const k = kind.toUpperCase().replace(/-/g, "_");
        const oauth = app(env[`${k}_CLIENT_ID`], env[`${k}_CLIENT_SECRET`]);
        return [
          kind,
          { ...(oauth ? { oauth } : {}), ...(env[`${k}_LOGIN_URL`] ? { loginUrl: env[`${k}_LOGIN_URL`] } : {}) },
        ];
      }),
  );
  return new CrmResolver({
    db,
    keyring: new Keyring(db, makeKms(keys, env)),
    fallback,
    connectors,
    ...(env.HUBSPOT_TOKEN && env.HUBSPOT_TENANT_ID
      ? { legacyHubspot: { token: env.HUBSPOT_TOKEN, tenantId: env.HUBSPOT_TENANT_ID } }
      : {}),
  });
}
