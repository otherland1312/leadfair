// The route registry: every feature module of the HTTP API, in registration order. app.ts builds the
// shared context and helpers once and calls registerRoutes; a new feature adds one entry here.
// Order matters only for middleware: the seat gate runs before the sync routes it guards.
import type { Db } from "@leadfair/db";
import { can } from "@leadfair/policy";
import type { Extractor } from "@leadfair/extraction";
import type { JobRunner } from "@leadfair/jobs";
import { registerDevRoutes } from "./auth/dev-routes.ts";
import { registerIdentityRoutes } from "./auth/routes.ts";
import type { AuthProvider, DevAuthProvider } from "./auth/providers.ts";
import { registerSetupRoutes } from "./badge-setup/routes.ts";
import { registerBillingRoutes, registerSeatGate } from "./billing/routes.ts";
import { registerBrandingRoutes } from "./branding/routes.ts";
import type { Edition } from "./config/index.ts";
import { publicOrigin, type ServiceConfig } from "./config/service.ts";
import type { CrmResolver } from "./crm/resolver.ts";
import { registerCrmRoutes } from "./crm/routes.ts";
import { registerDashboardRoutes } from "./dashboard/routes.ts";
import { registerDeviceRoutes } from "./devices/routes.ts";
import { registerDraftRoutes } from "./drafts/routes.ts";
import { registerFollowUpRoutes } from "./followup/routes.ts";
import { serveConsole } from "./http/console.ts";
import { isUuid, type App, type Ctx, type RouteHelpers } from "./http/index.ts";
import type { RateLimiter } from "./http/ratelimit.ts";
import { registerImportRoutes } from "./import/routes.ts";
import type { ServerKeys } from "./keys.ts";
import { registerLeadRoutes } from "./leads/routes.ts";
import { registerOfficeRoutes } from "./office/routes.ts";
import { registerPhotoRoutes } from "./photos/routes.ts";
import type { PhotoSourceResolver } from "./photos/source.ts";
import { registerPrivacyRoutes } from "./privacy/routes.ts";
import { registerReportRoutes } from "./reports/routes.ts";
import { registerHandoverRoutes } from "./routing/handover.ts";
import { registerTeamCommsRoutes, type PromiseProposer } from "./routing/team-comms.ts";
import { registerBoothRoutes } from "./signals/routes.ts";
import { registerSyncRoutes } from "./sync/routes.ts";
import { registerTeamsRoutes, type TeamsRouteOptions } from "./teams/routes.ts";
import { OAuthIssuer } from "./v1/auth.ts";
import { registerV1, type V1Options } from "./v1/index.ts";
import { registerWorkspaceRoutes } from "./workspace/routes.ts";
import type { Principal } from "./auth/principal.ts";

/** Everything a route module may use, built once per app. */
export interface RouteContext {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  extractor: Extractor;
  auth: AuthProvider[];
  devAuth?: DevAuthProvider;
  memberIssuer?: string;
  mode: Record<string, string>;
  keys: ServerKeys;
  /** keys.hashSecret, or the test harness's own */
  hashSecret: string;
  edition: Edition;
  service: ServiceConfig;
  promises: PromiseProposer;
  photoSources?: PhotoSourceResolver;
  teams?: TeamsRouteOptions;
  v1?: V1Options;
  extractBudgetMs?: number;
  backfillCap?: number;
  rates: { extract: RateLimiter; export: RateLimiter; verify: RateLimiter };
  /** take one request from a limiter; throws 429 with Retry-After when it is used up */
  limit: (c: Ctx, r: RateLimiter, p: Principal) => void;
}

export interface RouteModule {
  name: string;
  /** default: every edition */
  editions?: readonly Edition[];
  register: (app: App, x: RouteContext, h: RouteHelpers) => unknown;
}

const hosted = ["hosted"] as const;

export const ROUTE_MODULES: readonly RouteModule[] = [
  {
    name: "dev-auth",
    register: (app, x, h) => x.devAuth && registerDevRoutes(app, { devAuth: x.devAuth, crm: x.crm }, h),
  },
  {
    name: "workspace",
    register: (app, x, h) =>
      registerWorkspaceRoutes(
        app,
        {
          db: x.db,
          hashSecret: x.hashSecret,
          memberIssuer: x.memberIssuer,
          mode: x.mode,
          verifyLimit: (c, p) => x.limit(c, x.rates.verify, p),
        },
        h,
      ),
  },
  {
    name: "leads",
    register: (app, x, h) =>
      registerLeadRoutes(
        app,
        {
          db: x.db,
          jobs: x.jobs,
          crm: x.crm,
          extractor: x.extractor,
          hashSecret: x.hashSecret,
          extractRate: x.rates.extract,
          extractBudgetMs: x.extractBudgetMs,
          backfillCap: x.backfillCap,
        },
        h,
      ),
  },
  // @relation(REQ-F-092, scope=range_start)
  // A capturing login needs a seat of an active seat pool; must run before the sync routes
  { name: "seat-gate", editions: hosted, register: (app, x, h) => registerSeatGate(app, billingDeps(x), h) },
  // @relation(REQ-F-092, scope=range_end)
  {
    name: "sync",
    register: (app, x, h) =>
      registerSyncRoutes(app, {
        ...h,
        db: x.db,
        jobs: x.jobs,
        hashSecret: x.hashSecret,
        secretsKey: x.keys.derive("tenant-secrets"),
      }),
  },
  {
    name: "crm",
    register: (app, x, h) =>
      registerCrmRoutes(
        app,
        { db: x.db, jobs: x.jobs, crm: x.crm, exportLimit: (c, p) => x.limit(c, x.rates.export, p) },
        h,
      ),
  },
  { name: "handover", register: (app, x, h) => registerHandoverRoutes(app, { db: x.db }, h) },
  { name: "team-comms", register: (app, x, h) => registerTeamCommsRoutes(app, { db: x.db, promises: x.promises }, h) },
  { name: "reports", register: (app, x, h) => registerReportRoutes(app, { db: x.db }, h) },
  {
    name: "teams",
    register: (app, x, h) =>
      registerTeamsRoutes(
        app,
        { db: x.db, jobs: x.jobs, keyring: x.crm.cfg.keyring, consoleUrl: x.service.consoleUrl, ...x.teams },
        h,
      ),
  },
  { name: "drafts", register: (app, x, h) => registerDraftRoutes(app, { db: x.db }, h) },
  // public: how the console signs in, and which edition runs (no tenant data)
  {
    name: "auth-config",
    register: (app, x) => app.get("/api/auth/config", (c) => c.json({ ...x.service.login, edition: x.edition })),
  },
  { name: "billing", editions: hosted, register: (app, x, h) => registerBillingRoutes(app, billingDeps(x), h) },
  { name: "entitlements", register: (app, x, h) => registerEntitlementRoute(app, x, h) },
  { name: "privacy", register: (app, x, h) => registerPrivacyRoutes(app, core(x), h) },
  {
    name: "follow-up",
    register: (app, x, h) =>
      registerFollowUpRoutes(
        app,
        {
          db: x.db,
          jobs: x.jobs,
          hashSecret: x.hashSecret,
          dkimKey: x.keys.derive("dkim"),
          mail: x.service.mail,
          fromAddress: x.service.mailFrom,
          publicUrl: publicOrigin(x.service.consoleUrl),
          limits: followUpLimits(x),
        },
        h,
      ),
  },
  { name: "dashboard", register: (app, x, h) => registerDashboardRoutes(app, core(x), h) },
  {
    name: "badge-setup",
    register: (app, x, h) =>
      registerSetupRoutes(app, { db: x.db, jobs: x.jobs, secretsKey: x.keys.derive("tenant-secrets") }, h),
  },
  { name: "import", register: (app, x, h) => registerImportRoutes(app, { db: x.db, jobs: x.jobs }, h) },
  { name: "office", register: (app, x, h) => registerOfficeRoutes(app, core(x), h) },
  { name: "branding", register: (app, x, h) => registerBrandingRoutes(app, core(x), h) },
  {
    name: "photos",
    register: (app, x, h) =>
      registerPhotoRoutes(app, { ...core(x), ...(x.photoSources ? { photoSources: x.photoSources } : {}) }, h),
  },
  {
    name: "identity",
    register: (app, x, h) =>
      registerIdentityRoutes(
        app,
        {
          db: x.db,
          mail: x.service.mail,
          mailFrom: process.env.MAIL_IDENTITY_FROM ?? x.service.mailFrom,
          publicOrigin: publicOrigin(x.service.consoleUrl),
          consoleUrl: x.service.consoleUrl,
          hashSecret: x.hashSecret,
          totpKey: x.keys.derive("totp"),
          dev: !!x.devAuth,
        },
        h,
      ),
  },
  { name: "devices", register: (app, x, h) => registerDeviceRoutes(app, { db: x.db }, h) },
  {
    name: "booth",
    register: (app, x, h) =>
      registerBoothRoutes(
        app,
        {
          db: x.db,
          jobs: x.jobs,
          crm: x.crm,
          hashSecret: x.hashSecret,
          consoleUrl: x.service.consoleUrl,
          dev: !!x.devAuth,
        },
        h,
      ),
  },
  { name: "console", register: (app, x) => x.service.serveConsole && serveConsole(app, x.service.login) },
];

/** the dependencies most feature modules share */
const core = (x: RouteContext) => ({ db: x.db, jobs: x.jobs, hashSecret: x.hashSecret, keyring: x.crm.cfg.keyring });

/** follow-up and visitor mail limits; the paid-licence rule applies to the hosted edition only */
export const followUpLimits = (x: Pick<RouteContext, "edition" | "service">) => ({
  ...x.service.catalogue.followUp,
  requirePaidLicence: x.edition === "hosted",
});

export const billingDeps = (x: Pick<RouteContext, "db" | "jobs" | "service">) => ({
  db: x.db,
  jobs: x.jobs,
  catalogue: x.service.catalogue,
  stripe: x.service.stripe,
  webhookSecret: x.service.webhookSecret,
  consoleUrl: x.service.consoleUrl,
});

/**
 * GET /api/entitlements: may this event push to the CRM, until when, the soft limits. The self-hosted
 * edition has no licences, so every event is licensed without limits.
 */
function registerEntitlementRoute(app: App, x: RouteContext, h: RouteHelpers) {
  if (x.edition === "hosted") return; // part of the billing routes
  app.get("/api/entitlements", async (c) => {
    const p = h.need(c, "event.read");
    const eventId = c.req.query("event");
    if (!isUuid(eventId)) return h.fail(400, "event query parameter (uuid) is required");
    if (!can(p, "event.read", { eventId }).allow) h.fail(404, "not found");
    const ev = await x.db.read(p.tenantId, (q) =>
      q.query("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [p.tenantId, eventId]),
    );
    if (!ev.rowCount) h.fail(404, "not found");
    return c.json(selfHostedEntitlement(eventId));
  });
}

export const selfHostedEntitlement = (eventId: string) => ({
  eventId,
  licensed: true,
  via: "self_hosted" as const,
  licenceId: null,
  validUntil: null,
  staffLimit: null,
  deviceLimit: null,
  trialLeft: 0,
  staffUsed: 0,
  devicePeak: 0,
  overage: { staff: 0, devices: 0, seats: 0 },
});

export function registerRoutes(app: App, x: RouteContext, h: RouteHelpers) {
  for (const m of ROUTE_MODULES) if (!m.editions || m.editions.includes(x.edition)) m.register(app, x, h);
  // the public REST API /v1 + webhook management (SPEC-17/18); returned for tests
  const oauth = x.v1?.oauth ?? OAuthIssuer.fromEnv(process.env, x.keys.derive("oauth-token"));
  return registerV1(app, {
    db: x.db,
    jobs: x.jobs,
    keyring: x.crm.cfg.keyring,
    auth: x.auth,
    edition: x.edition,
    options: { ...x.v1, oauth },
  });
}
