// Integration harness: the real app (Hono) + real Postgres (RLS, app role) + real graphile-worker,
// with fake CRM per tenant and the mock/scripted extractor. Requires tools/db/reset-test-db.ts first.
// CRM integrations run against in-process HubSpot / Salesforce simulators (one per connected
// account), routed by credential and instance host; tokens are sealed with a per-run test KMS key.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import pg from "pg";
import { Db, requireEnv, withDatabase } from "@leadfair/db";
import { EventConfig } from "@leadfair/domain";
import { FakeCrm, type Fetch } from "@leadfair/connector-sdk";
import { HubSpotSimulator } from "@leadfair/connector-hubspot/simulator";
import { SalesforceSimulator } from "@leadfair/connector-salesforce/simulator";
import { MockExtractor, type Extractor } from "@leadfair/extraction";
import { GraphileJobRunner } from "@leadfair/jobs";
import { createApp, type AppDeps } from "../../apps/api/src/app.ts";
import { DevAuthProvider } from "../../apps/api/src/auth/providers.ts";
import { CrmResolver, type CrmConfig } from "../../apps/api/src/crm/resolver.ts";
import { EnvKms, Keyring } from "../../apps/api/src/crm/secrets.ts";
import { ServerKeys } from "../../apps/api/src/keys.ts";
import type { Edition } from "../../apps/api/src/config/index.ts";
import { registerJobs, type JobDeps } from "../../apps/api/src/jobs/pipeline.ts";
import { registerBadgeJobs } from "../../apps/api/src/sync/badge.ts";
import { setLogSink } from "../../apps/api/src/obs/log.ts";
import { JOBS_POOL_EXTRA, OWNER_POOL, POOL_WAIT_MS, reserve } from "./pg-budget.ts";
import { serviceDefaults, type ServiceConfig } from "../../apps/api/src/config/service.ts";
import { registerServiceJobs } from "../../apps/api/src/jobs/index.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { egressFetch, type EgressFetch } from "@leadfair/egress";
import { OAuthIssuer } from "../../apps/api/src/v1/auth.ts";
import { registerOpenPlatformJobs, type OpenPlatformJobDeps } from "../../apps/api/src/v1/jobs.ts";
import { runMaintenance, type MaintenanceOptions } from "../../apps/api/src/webhooks/maintenance.ts";
import { registerSignalJobs, type SignalDeps } from "../../apps/api/src/signals/dispatcher.ts";

/** webhook receivers in tests listen on 127.0.0.1 over http, so the egress guard allows that here only. */
export const TEST_EGRESS = { allowHttp: true, allowPrivate: true, timeoutMs: 3_000, maxBytes: 64 * 1024 };

export const TEST_DB = process.env.TEST_DATABASE_NAME ?? "leadfair_test";
/** the server key hierarchy of every integration test (fixed, so tests can compute tokens and hashes) */
export const TEST_KEYS = new ServerKeys(createHash("sha256").update("leadfair integration tests").digest());
export const TEST_HASH_SECRET = TEST_KEYS.hashSecret;
export const TEST_DKIM_KEY = TEST_KEYS.derive("dkim");
export const appUrl = () => withDatabase(requireEnv("DATABASE_URL"), TEST_DB);
export const ownerUrl = () => withDatabase(requireEnv("DATABASE_OWNER_URL"), TEST_DB);
export const jobsUrl = () => withDatabase(requireEnv("DATABASE_JOBS_URL"), TEST_DB);
export const demoEvent = EventConfig.parse(
  JSON.parse(readFileSync(join(import.meta.dirname, "../../apps/api/src/event.json"), "utf8")),
);

export const logLines: string[] = [];
setLogSink((l) => {
  logLines.push(l);
  if (process.env.TEST_LOG === "1") process.stdout.write(l + "\n");
});

export const OAUTH = {
  hubspot: {
    clientId: "hs-test-client",
    clientSecret: "hs-test-secret",
    redirectUri: "https://app.leadfair.test/integrations/callback",
  },
  salesforce: {
    clientId: "sf-test-client",
    clientSecret: "sf-test-secret",
    redirectUri: "https://app.leadfair.test/integrations/callback",
  },
};

/** Dispatch CRM HTTP to the simulated account that owns the credential (or the instance host). */
class SimRouter {
  hubspot: HubSpotSimulator[] = [];
  salesforce: SalesforceSimulator[] = [];
  fetch: Fetch = async (url, init = {}) => {
    const u = new URL(url);
    const bearer = /^Bearer (.+)$/.exec(new Headers(init.headers).get("authorization") ?? "")?.[1];
    const form =
      init.body && String(new Headers(init.headers).get("content-type")).includes("form")
        ? Object.fromEntries(new URLSearchParams(String(init.body)))
        : {};
    const cred = [
      bearer,
      form.code,
      form.refresh_token,
      form.token,
      decodeURIComponent(u.pathname.split("/").pop() ?? ""),
    ].filter(Boolean) as string[];
    const pick = <T extends { owns(c: string): boolean }>(list: T[]) =>
      list.find((s) => cred.some((c) => s.owns(c))) ?? list[list.length - 1];
    if (u.host.endsWith("hubapi.com") || u.host === "app.hubspot.com") {
      const sim = pick(this.hubspot);
      if (!sim) throw new TypeError("fetch failed: no simulated HubSpot account");
      return sim.fetch(url, init);
    }
    if (u.host.endsWith("salesforce.com")) {
      const sim = this.salesforce.find((s) => new URL(s.instanceUrl).host === u.host) ?? pick(this.salesforce);
      if (!sim) throw new TypeError("fetch failed: no simulated Salesforce org");
      return sim.fetch(url, init);
    }
    throw new TypeError(`fetch failed: ${u.host} is not reachable from tests`);
  };
}

export async function harness(
  opts: {
    extractor?: Extractor;
    worker?: boolean;
    crmFallback?: "fake" | "none";
    concurrency?: number;
    poolMax?: number;
    /** bounded wait for a pool connection (default POOL_WAIT_MS of pg-budget) */ poolWaitMs?: number;
    /** fair share per tenant (ADR-038) (default tenantShare(poolMax)); single-tenant load tests lift it */ perTenantMax?: number;
    crmLimits?: CrmConfig["limits"];
    realClock?: boolean;
    push?: JobDeps["push"];
    hubspotSearchLagMs?: number;
    /** default: TEST_DATABASE_NAME */ database?: string;
    app?: Partial<AppDeps>;
    /** B5 webhook delivery seams; `concurrency` = webhook pool workers (default min(concurrency, 4)) */ webhooks?: {
      fetch?: EgressFetch;
      clock?: OpenPlatformJobDeps["clock"];
      retry?: OpenPlatformJobDeps["retry"];
      limits?: OpenPlatformJobDeps["limits"];
      concurrency?: number;
    };
    /** CRM licence gate */ licence?: JobDeps["licence"];
    /** CRM outage threshold / probe / retry (ms) */ incident?: JobDeps["incident"];
    /** billing / mail config */ service?: Partial<ServiceConfig>;
    /** default hosted: most suites test billing, passes and seats */ edition?: Edition;
    /** booth signal channels and dispatcher seams (default: no channel) */ signals?: Partial<
      Pick<SignalDeps, "channels" | "clock" | "retry" | "random">
    >;
  } = {},
) {
  const dbName = opts.database ?? TEST_DB;
  // pool sizes come from the test and are reserved against the suite budget (tests/helpers/pg-budget.ts)
  const file = basename(process.argv[1] ?? "?").replace(/\.(int|ps)\.test\.ts$/, "");
  const name = (pool: string) => `lct:${file}:${pool}`;
  const concurrency = opts.concurrency ?? 2;
  // the webhook jobs run in their own graphile runner (own workers + own LISTEN connection)
  const webhookConcurrency = opts.webhooks?.concurrency ?? Math.min(concurrency, 4);
  const sizes = { app: opts.poolMax ?? 8, owner: OWNER_POOL, jobs: concurrency + webhookConcurrency + JOBS_POOL_EXTRA };
  const release = reserve(
    `harness in ${file} (app ${sizes.app} + owner ${sizes.owner} + jobs ${sizes.jobs})`,
    sizes.app + sizes.owner + sizes.jobs,
  );
  const pool = (url: string, max: number, n: string) =>
    new pg.Pool({
      connectionString: withDatabase(requireEnv(url), dbName),
      max,
      connectionTimeoutMillis: opts.poolWaitMs ?? POOL_WAIT_MS,
      application_name: name(n),
    });
  // one job namespace per harness: graphile tasks and the jobs SQL enqueues itself (webhook fan-out)
  const namespace = `t${randomUUID().slice(0, 8)}`;
  const db = new Db(pool("DATABASE_URL", sizes.app, "app"), {
    jobNamespace: namespace,
    ...(opts.perTenantMax ? { perTenantMax: opts.perTenantMax } : {}),
  });
  const owner = pool("DATABASE_OWNER_URL", sizes.owner, "owner");
  const jobsPool = pool("DATABASE_JOBS_URL", sizes.jobs, "jobs");
  for (const p of [db.pool, owner, jobsPool]) {
    p.on("error", () => {});
    p.on("connect", (c) => c.on("error", () => {}));
  }
  const jobs = new GraphileJobRunner({
    pool: jobsPool,
    namespace,
    concurrency,
    pools: { webhooks: webhookConcurrency },
    pollInterval: 200,
    log: process.env.TEST_LOG === "1" ? (l, m) => console.log(l, m) : () => {},
  });
  const sims = new SimRouter();
  const keyring = new Keyring(db, new EnvKms(randomBytes(32)));
  const edition = opts.edition ?? "hosted";
  const crm = new CrmResolver({
    db,
    keyring,
    fetch: sims.fetch,
    fallback: opts.crmFallback ?? "fake",
    connectors: {
      hubspot: {
        oauth: OAUTH.hubspot,
        ...(opts.hubspotSearchLagMs !== undefined ? { searchLagMs: opts.hubspotSearchLagMs } : {}),
      },
      salesforce: { oauth: OAUTH.salesforce },
    },
    ...(opts.realClock ? {} : { clock: { now: () => Date.now(), sleep: async () => {} } }),
    ...(opts.crmLimits ? { limits: opts.crmLimits } : {}),
  });
  const extractor = opts.extractor ?? new MockExtractor();
  const dev = new DevAuthProvider("test-secret-".padEnd(40, "x"));
  // the CRM reconnect mail and the owner digest use the harness mail provider (h.mail)
  const mail = (opts.service?.mail as MemoryMailProvider | undefined) ?? new MemoryMailProvider();
  registerJobs({
    db,
    jobs,
    crm,
    extractor,
    hashSecret: TEST_HASH_SECRET,
    extractCallTimeoutMs: 2_000,
    mail,
    mailFrom: "crm@leadfair.test",
    digestCron: false,
    ...(opts.push ? { push: opts.push } : {}),
    ...(opts.licence ? { licence: opts.licence } : {}),
    ...(opts.incident ? { incident: opts.incident } : {}),
  });
  registerBadgeJobs({ db, jobs, secretsKey: TEST_KEYS.derive("tenant-secrets") });
  const webhookFetch = opts.webhooks?.fetch ?? egressFetch(TEST_EGRESS);
  const deliverer = registerOpenPlatformJobs({
    db,
    jobs,
    keyring,
    fetch: webhookFetch,
    ...(opts.webhooks?.clock ? { clock: opts.webhooks.clock } : {}),
    ...(opts.webhooks?.retry ? { retry: opts.webhooks.retry } : {}),
    ...(opts.webhooks?.limits ? { limits: opts.webhooks.limits } : {}),
    maintenanceCron: false,
  });
  const signals = registerSignalJobs({
    db,
    jobs,
    channels: opts.signals?.channels ?? [],
    ...(opts.signals?.clock ? { clock: opts.signals.clock } : {}),
    ...(opts.signals?.retry ? { retry: opts.signals.retry } : {}),
    ...(opts.signals?.random ? { random: opts.signals.random } : {}),
  });
  const oauth = new OAuthIssuer("test-oauth-secret-".padEnd(48, "0123456789abcdef"));
  registerServiceJobs(
    { db, jobs, crm, hashSecret: TEST_HASH_SECRET, keys: TEST_KEYS },
    serviceDefaults({ ...opts.service, edition, mail, mailFrom: opts.service?.mailFrom ?? "followup@leadfair.test" }),
  );
  const app = createApp({
    db,
    jobs,
    crm,
    extractor,
    keys: TEST_KEYS,
    edition,
    auth: [dev],
    devAuth: dev,
    mode: { test: "1" },
    serveWeb: false,
    ...opts.app,
    service: { ...opts.service, mail, ...opts.app?.service },
    v1: {
      oauth,
      egress: TEST_EGRESS,
      verifyFetch: webhookFetch,
      limits: {
        perKey: { capacity: 10_000, ratePerSec: 10_000 },
        perTenant: { capacity: 100_000, ratePerSec: 100_000 },
      },
      ...opts.app?.v1,
    },
  });
  if (opts.worker !== false) await jobs.start();

  const call = async (
    method: string,
    path: string,
    o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
  ) => {
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (o.token) headers.authorization = `Bearer ${o.token}`;
    if (o.body !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, {
      method,
      headers,
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString("utf8");
    let json: any = undefined;
    try {
      json = JSON.parse(text);
    } catch {
      /* nothing to do */
    }
    return { status: res.status, json, text, buf, headers: res.headers };
  };
  const login = async (email: string, mfa = true) =>
    (await call("POST", "/api/dev/login", { body: { email, mfa } })).json.token as string;

  /** Sign up a fresh workspace with an owner, the demo event and a device key. */
  const workspace = async (name: string) => {
    const ownerEmail = `owner-${randomUUID().slice(0, 8)}@${name.toLowerCase()}.test`;
    const ownerToken = await login(ownerEmail);
    const t = await call("POST", "/api/tenants", { token: ownerToken, body: { name } });
    if (t.status !== 201) throw new Error(`signup failed ${t.status} ${t.text}`);
    const tenantId = t.json.tenant.id as string;
    const ev = await call("POST", "/api/events", {
      token: ownerToken,
      body: { slug: "demo", name: `${name} Messe`, questionnaire: demoEvent.questionnaire },
    });
    if (ev.status !== 201) throw new Error(`event failed ${ev.status} ${ev.text}`);
    const key = await call("POST", "/api/api-keys", {
      token: ownerToken,
      body: {
        name: "device",
        scopes: ["tenant.read", "event.read", "lead.capture", "lead.read", "lead.export", "extract.run"],
      },
    });
    return {
      tenantId,
      ownerToken,
      ownerEmail,
      eventId: ev.json.id as string,
      deviceKey: key.json.key as string,
      deviceKeyId: key.json.id as string,
    };
  };

  const lead = (eventId: string, over: Record<string, unknown> = {}) => ({
    id: randomUUID(),
    eventId,
    source: "manual",
    contact: { firstName: "Max", lastName: "Muster", email: "max@muster.de", company: "Muster AG" },
    answers: { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true },
    consent: { marketingEmail: true, capturedAt: new Date().toISOString(), noticeVersion: "v1" },
    capturedBy: "booth1",
    capturedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    ...over,
  });

  const fakeCrm = (tenantId: string): FakeCrm => crm.forTenant(tenantId);

  /**
   * Wait until the connect-time CRM backfill job ran: otherwise it races the per-lead push of a lead
   * written right after the connection (both are valid paths; tests that look at one path need it settled).
   */
  const backfillSettled = async () => {
    if (opts.worker === false) return;
    const end = Date.now() + 10_000;
    while (Date.now() < end) {
      const r = await jobsPool.query(
        "select count(*)::int as n from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = $1",
        [`${namespace}.crm.backfill`],
      );
      if (r.rows[0].n === 0) return;
      await new Promise((x) => setTimeout(x, 25));
    }
  };

  /** Connect a new simulated HubSpot portal through the OAuth app flow (start -> consent -> complete). */
  const connectHubSpot = async (ws: { ownerToken: string }, o: { externalIdProperty?: boolean } = {}) => {
    const sim = new HubSpotSimulator({
      clientId: OAUTH.hubspot.clientId,
      clientSecret: OAUTH.hubspot.clientSecret,
      ...o,
    });
    sims.hubspot.push(sim);
    const start = await call("POST", "/api/integrations", {
      token: ws.ownerToken,
      body: { kind: "hubspot", auth: "oauth" },
    });
    if (start.status !== 201) throw new Error(`oauth start ${start.status} ${start.text}`);
    const done = await call("POST", "/api/integrations/oauth/complete", {
      token: ws.ownerToken,
      body: { state: start.json.state, code: sim.issueCode() },
    });
    if (done.status !== 200) throw new Error(`oauth complete ${done.status} ${done.text}`);
    await backfillSettled();
    return { sim, integrationId: start.json.integrationId as string, start: start.json, done: done.json };
  };

  /** Connect a new simulated Salesforce org (web-server flow with PKCE). */
  const connectSalesforce = async (
    ws: { ownerToken: string },
    o: { mode?: "lead" | "contact_account"; externalIdField?: string | null } = {},
  ) => {
    const sim = new SalesforceSimulator({
      clientId: OAUTH.salesforce.clientId,
      clientSecret: OAUTH.salesforce.clientSecret,
      instanceUrl: `https://org${sims.salesforce.length + 1}-${randomUUID().slice(0, 6)}.my.salesforce.com`,
      ...(o.externalIdField === null ? {} : { externalIdField: o.externalIdField ?? "Leadfair_Id__c" }),
    });
    sims.salesforce.push(sim);
    const start = await call("POST", "/api/integrations", {
      token: ws.ownerToken,
      body: {
        kind: "salesforce",
        auth: "oauth",
        ...(o.mode ? { mode: o.mode } : {}),
        loginUrl: "https://test.salesforce.com",
      },
    });
    if (start.status !== 201) throw new Error(`oauth start ${start.status} ${start.text}`);
    const challenge = new URL(start.json.authorizeUrl).searchParams.get("code_challenge")!;
    const done = await call("POST", "/api/integrations/oauth/complete", {
      token: ws.ownerToken,
      body: { state: start.json.state, code: sim.issueCode(challenge) },
    });
    if (done.status !== 200) throw new Error(`oauth complete ${done.status} ${done.text}`);
    await backfillSettled();
    return { sim, integrationId: start.json.integrationId as string, start: start.json, done: done.json };
  };

  /** Poll until fn() is truthy (jobs run asynchronously). */
  const until = async <T>(fn: () => Promise<T> | T, ms = 15_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) {
        // diagnosis for rare timeouts: the last job/app log lines (request lines left out)
        const tail = logLines.filter((l) => !l.includes('"msg":"request"')).slice(-15);
        throw new Error(`timed out waiting for condition after ${ms} ms; last log lines:\n${tail.join("\n")}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  const stop = async () => {
    await jobs.stop();
    await jobsPool.end();
    await db.end();
    await owner.end();
    release();
  };
  /** the maintenance job's work, run now (tests do not wait for the minute cron) */
  const maintenance = (o: MaintenanceOptions = {}) => runMaintenance(db, deliverer, o);
  return {
    app,
    db,
    owner,
    jobsPool,
    jobs,
    crm,
    keyring,
    sims,
    dev,
    call,
    login,
    workspace,
    lead,
    fakeCrm,
    connectHubSpot,
    connectSalesforce,
    until,
    stop,
    mail,
    deliverer,
    oauth,
    namespace,
    maintenance,
    signals,
  };
}
export type Harness = Awaited<ReturnType<typeof harness>>;
