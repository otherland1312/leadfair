// Which CRM a tenant pushes to (SPEC-12): the tenant's active `integration` row, with tokens
// decrypted from the tenant key (secrets.ts), refreshed centrally, rate limited per integration in
// Postgres, and the active mapping version. Tenants without an integration get the in-memory
// FakeCrm (dev/test) or nothing (production: leads wait until a CRM is connected).
import type { Db } from "@leadfair/db";
import { MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  FAKE_TEMPLATE,
  FakeCrm,
  StaticToken,
  mapObject,
  type CanonicalLead,
  type Clock,
  type ConsentUpdate,
  type CrmConnector,
  type Fetch,
  type OAuthApp,
  type OAuthFlow,
  type RateLimitPolicy,
  type RemoteRef,
  type RemoteSchema,
  type TokenProvider,
  type TokenSet,
} from "@leadfair/connector-sdk";
import type { ConnectorDefinition, ConnectorRegistry, ConnectorSettings } from "@leadfair/connector-sdk";
import { builtInConnectors } from "./connectors.ts";
import {
  activeIntegration,
  activeMapping,
  cachedSchema,
  getIntegration,
  PgRateLimiter,
  type IntegrationRow,
} from "./store.ts";
import type { Keyring } from "./secrets.ts";
import { log } from "../obs/log.ts";

export interface CrmConfig {
  db: Db;
  keyring: Keyring;
  /** all CRM HTTP goes through this (tests: simulators) */
  fetch?: Fetch;
  /** operator settings and OAuth app per connector kind (from the server environment) */
  connectors?: Record<string, ConnectorSettings & { oauth?: OAuthApp }>;
  /** default: the process-wide registry with the built-in connectors */
  registry?: ConnectorRegistry;
  /** tenants without an integration: "fake" = in-memory demo CRM (dev/test), "none" = wait */
  fallback: "fake" | "none";
  /** compatibility: HUBSPOT_TOKEN for exactly one tenant, without an integration row */
  legacyHubspot?: { token: string; tenantId: string };
  /** tests: no real sleeping in backoff and limiter waits */
  clock?: Clock;
  /** override the default rate-limit policy per CRM (e.g. a HubSpot Enterprise tier, load tests) */
  limits?: Record<string, RateLimitPolicy>;
}

/** an integration exists but cannot be pushed to yet (no active mapping) */
export interface BlockedCrm {
  blocked: string;
  key: string;
}

export interface ResolvedCrm {
  /** journal / link namespace: the integration id, or "fake" / "env-hubspot" */
  key: string;
  /** connector kind, or "fake" for the demo CRM */
  kind: string;
  connector: CrmConnector;
  mapping: MappingDoc;
  mappingVersion: number | null;
  schema: RemoteSchema | null;
  integrationId: string | null;
  /** Salesforce instance (deep links) */
  instanceUrl?: string | null;
}

/** the demo CRM (dev/test) is not a registered connector */
export const FAKE_KIND = "fake";
const FAKE_TEMPLATES: Readonly<Record<string, unknown>> = { contact_company: FAKE_TEMPLATE };

/** The connector definition of a kind; throws for kinds this server does not ship. */
export function connectorDef(kind: string, registry: ConnectorRegistry = builtInConnectors()): ConnectorDefinition {
  const d = registry.get(kind);
  if (!d) throw new ConnectorError(`no CRM connector "${kind}" on this server`, false, 400, { code: "MAPPING" });
  return d;
}

/** The mapping templates of a kind, by mode. */
export function templatesOf(kind: string, registry?: ConnectorRegistry): Readonly<Record<string, unknown>> {
  return kind === FAKE_KIND ? FAKE_TEMPLATES : connectorDef(kind, registry).templates;
}

export function templateFor(kind: string, mode?: string, registry?: ConnectorRegistry): MappingDoc {
  const m = mode ?? (kind === FAKE_KIND ? "contact_company" : connectorDef(kind, registry).defaultMode);
  const t = templatesOf(kind, registry)[m];
  if (!t) throw new ConnectorError(`no ${kind} template for mode ${mode}`, false, 400, { code: "MAPPING" });
  return MappingDoc.parse(t);
}

// @relation(REQ-F-062, scope=range_start)
/** Drop external-id fields the CRM does not have (the push then relies on matching). */
export function effectiveMapping(doc: MappingDoc, schema: RemoteSchema | null): MappingDoc {
  if (!schema) return doc;
  return {
    ...doc,
    objects: doc.objects.map((o) => {
      const so = schema.objects.find((x) => x.name === o.object);
      if (!o.externalIdField || !so || so.fields.some((f) => f.name === o.externalIdField)) return o;
      const { externalIdField: _x, ...rest } = o;
      return rest;
    }),
  };
}
// @relation(REQ-F-062, scope=range_end)

// @relation(US-114-AC2, scope=range_start)
/**
 * : the default mapping for a connected CRM. Rating, contact type and intention are
 * added on the person when the CRM has fields for them (HubSpot: created by ensureConversationProperties;
 * Salesforce: custom fields an admin created; Lead mode always maps the standard Lead.Rating).
 */
export function defaultMapping(
  kind: string,
  mode: string | undefined,
  schema: RemoteSchema | null,
  registry?: ConnectorRegistry,
): MappingDoc {
  const doc = templateFor(kind, mode, registry);
  const extra = kind === FAKE_KIND ? [] : (connectorDef(kind, registry).conversationFields?.(doc.mode) ?? []);
  if (!extra.length || !schema) return effectiveMapping(doc, schema);
  const withExtra = MappingDoc.parse({
    ...doc,
    objects: doc.objects.map((o) => {
      if (o.role !== "person") return o;
      const so = schema.objects.find((x) => x.name === o.object);
      const add = extra.filter(
        (f) =>
          so?.fields.some((x) => x.name === f.target && (x.createable || x.updateable)) &&
          !o.fields.some((y) => y.target === f.target),
      );
      return { ...o, fields: [...o.fields, ...add] };
    }),
  });
  return effectiveMapping(withExtra, schema);
}
// @relation(US-114-AC2, scope=range_end)

// @relation(US-334, scope=range_start)
/** Deep link into the CRM UI for a record (null when the CRM has no stable record URL) */
export function crmRecordUrl(
  crm: { kind: string; connector: CrmConnector },
  ref: RemoteRef,
  instanceUrl?: string | null,
  registry: ConnectorRegistry = builtInConnectors(),
): string | null {
  const def = registry.get(crm.kind);
  if (def?.recordUrl) return def.recordUrl(ref, instanceUrl);
  return crm.connector.recordUrl?.(ref) ?? null;
}
// @relation(US-334, scope=range_end)

// @relation(US-235-AC2, US-404-AC1, scope=range_start)
/**
 * Mail consent hook: write the consent state into the CRM record. The fields
 * are the active mapping's consent.* fields of the person. Marketing permission = what the mail module reports AND
 * lead_marketing_permission() of a conversation linked to this record (booth consent + confirmed DOI,
 * not withdrawn, not suppressed): a withdrawal always writes "no".
 */
export function withConsent(
  conn: CrmConnector,
  mapping: MappingDoc,
  db: Db,
  tenantId: string,
  crmKey: string,
): CrmConnector & { updateConsent(ref: RemoteRef, c: ConsentUpdate): Promise<void> } {
  const updateConsent = async (ref: RemoteRef, c: ConsentUpdate) => {
    const om = mapping.objects.find((o) => o.role === "person");
    const fields = (om?.fields ?? []).filter((f) => f.source.startsWith("consent."));
    if (!om || !fields.length) return;
    // one contact-level rule: yes only while some conversation linked to this record in this
    // integration has the derived permission AND none withdrew (a withdrawal or suppression always wins)
    const r = await db.read(tenantId, (q) =>
      q.query(
        `select bool_or(lead_marketing_permission($1, s.lead_id)) as ok,
                bool_or(exists (select 1 from consent_record cr where cr.tenant_id = s.tenant_id and cr.lead_id = s.lead_id and cr.purpose = 'marketing_email' and cr.withdrawn_at is not null)) as withdrawn,
                count(*)::int as n
         from lead_sync s where s.tenant_id = $1 and s.target = 'crm' and s.crm_id = $2 and s.integration_key = $3`,
        [tenantId, ref.id, crmKey],
      ),
    );
    const row = r.rows[0] ?? {};
    const permitted = row.n > 0 ? Boolean(row.ok) && !row.withdrawn && c.marketingEmail : false;
    const lead = {
      id: "consent",
      contact: {},
      answers: {},
      questions: [],
      lead: { source: "consent", capturedAt: c.doiConfirmedAt ?? new Date().toISOString(), capturedBy: "consent" },
      event: { id: "", name: "" },
      consent: {
        marketingEmail: permitted,
        capturedAt: c.doiConfirmedAt ?? c.withdrawnAt ?? new Date().toISOString(),
        noticeVersion: c.textVersion ?? "",
      },
      answerSummary: "",
      activityBody: "",
    } as unknown as CanonicalLead;
    const payload = mapObject({ ...om, fields }, lead).fields;
    if (!Object.keys(payload).length) return;
    // a consent change is our own status: it overwrites (no complement-only here)
    await conn.update(ref.object, ref.id, payload);
  };
  return new Proxy(conn, {
    get(t, p) {
      // a connector (or a test double) with its own updateConsent keeps it
      if (p === "updateConsent")
        return typeof (t as { updateConsent?: unknown }).updateConsent === "function"
          ? (t as unknown as { updateConsent: typeof updateConsent }).updateConsent.bind(t)
          : updateConsent;
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as CrmConnector & { updateConsent(ref: RemoteRef, c: ConsentUpdate): Promise<void> };
}
// @relation(US-235-AC2, US-404-AC1, scope=range_end)

export const SECRET_PURPOSE = "integration.secret";

export class CrmResolver {
  readonly cfg: CrmConfig;
  private fakes = new Map<string, FakeCrm>();
  private connectors = new Map<string, { version: string; c: CrmConnector }>();
  private legacy: CrmConnector | null;
  readonly registry: ConnectorRegistry;
  constructor(cfg: CrmConfig) {
    this.cfg = cfg;
    this.registry = cfg.registry ?? builtInConnectors();
    const hs = this.registry.get("hubspot");
    this.legacy =
      cfg.legacyHubspot && hs
        ? hs.create({ tokens: new StaticToken(cfg.legacyHubspot.token), ...(cfg.fetch ? { fetch: cfg.fetch } : {}) })
        : null;
  }

  /** the connector definition of a kind (throws for unknown kinds) */
  definition(kind: string): ConnectorDefinition {
    return connectorDef(kind, this.registry);
  }

  /**
   * The demo CRM's mapping (dev/test): the fake template; a workspace may switch the deal per
   * intention on with tenant.settings.fakeCrm.deals = true (tests of the deal write).
   */
  private async fakeMapping(tenantId: string): Promise<MappingDoc> {
    const s = (
      await this.cfg.db.read(tenantId, (q) =>
        q.query("select settings -> 'fakeCrm' as f from tenant where id = $1", [tenantId]),
      )
    ).rows[0]?.f;
    const doc = MappingDoc.parse(FAKE_TEMPLATE);
    if (s?.deals === true && doc.deal)
      return {
        ...doc,
        deal: {
          ...doc.deal,
          enabled: true,
          ...(Array.isArray(s.dealIntentions) ? { intentions: s.dealIntentions.map(String) } : {}),
        },
      };
    return doc;
  }

  /** The demo CRM of a tenant (dev/test; GET /api/crm). */
  forTenant(tenantId: string): FakeCrm {
    let f = this.fakes.get(tenantId);
    if (!f) this.fakes.set(tenantId, (f = new FakeCrm()));
    return f;
  }

  async resolve(tenantId: string): Promise<ResolvedCrm | BlockedCrm | null> {
    const loaded = await this.cfg.db.read(tenantId, async (q) => {
      const i = await activeIntegration(q, tenantId);
      if (!i) return null;
      return {
        i,
        mapping: await activeMapping(q, tenantId, i.row.id),
        schema: await cachedSchema(q, tenantId, i.row.id, Number.POSITIVE_INFINITY),
      };
    });
    if (!loaded) {
      if (this.legacy && this.cfg.legacyHubspot?.tenantId === tenantId)
        return {
          key: "env-hubspot",
          kind: "hubspot",
          connector: withConsent(this.legacy, templateFor("hubspot"), this.cfg.db, tenantId, "env-hubspot"),
          mapping: templateFor("hubspot"),
          mappingVersion: null,
          schema: null,
          integrationId: null,
        };
      if (this.cfg.fallback === "fake") {
        const mapping = await this.fakeMapping(tenantId);
        return {
          key: "fake",
          kind: "fake",
          connector: withConsent(this.forTenant(tenantId), mapping, this.cfg.db, tenantId, "fake"),
          mapping,
          mappingVersion: null,
          schema: null,
          integrationId: null,
        };
      }
      return null;
    }
    const { i, mapping, schema } = loaded;
    // never fall back to the template when the mapping failed its dry-run (draft only)
    if (!mapping) return { blocked: "waiting for an active CRM mapping", key: i.row.id };
    const doc = effectiveMapping(mapping.doc, schema);
    return {
      key: i.row.id,
      kind: i.row.kind,
      connector: withConsent(this.connector(tenantId, i.row), doc, this.cfg.db, tenantId, i.row.id),
      mapping: doc,
      mappingVersion: mapping.version,
      schema,
      integrationId: i.row.id,
      instanceUrl: i.row.instanceUrl,
    };
  }

  /** Connector for an integration row (cached per row version). */
  connector(tenantId: string, row: IntegrationRow): CrmConnector {
    const cacheKey = `${tenantId}:${row.id}`;
    const v = `${row.updatedAt}:${row.status}`;
    const hit = this.connectors.get(cacheKey);
    if (hit && hit.version === v) return hit.c;
    const tokens = new StoredTokens(this, tenantId, row.id);
    const def = this.definition(row.kind);
    const policy = this.cfg.limits?.[row.kind] ?? def.limits;
    const limiter = new PgRateLimiter(
      this.cfg.db,
      tenantId,
      row.id,
      policy,
      this.cfg.clock ? (ms) => this.cfg.clock!.sleep(ms) : undefined,
    );
    const { oauth: _app, ...settings } = this.cfg.connectors?.[row.kind] ?? {};
    const c = def.create({
      tokens,
      limiter,
      accountId: row.accountId,
      instanceUrl: async () => (await tokens.tokenSet()).instanceUrl ?? row.instanceUrl ?? "",
      settings,
      ...(this.cfg.fetch ? { fetch: this.cfg.fetch } : {}),
      ...(this.cfg.clock ? { clock: this.cfg.clock } : {}),
    });
    this.connectors.set(cacheKey, { version: v, c });
    return c;
  }

  /** OAuth flow of a kind, or null when the operator configured no OAuth app for it (or the CRM has none) */
  oauthFlow(kind: string, loginUrl?: string): OAuthFlow | null {
    const def = this.registry.get(kind);
    const { oauth: app, ...settings } = this.cfg.connectors?.[kind] ?? {};
    if (!def?.oauth || !app) return null;
    return def.oauth(app, {
      settings,
      ...(loginUrl ? { loginUrl } : {}),
      ...(this.cfg.fetch ? { fetch: this.cfg.fetch } : {}),
    });
  }
}

/**
 * Tokens of one integration, decrypted on demand. OAuth access tokens are refreshed centrally:
 * before expiry, or after a 401. The refresh holds the integration row lock, so concurrent workers
 * refresh once and the others pick up the stored result.
 */
class StoredTokens implements TokenProvider {
  private cache: { set: TokenSet; until: number } | null = null;
  private readonly r: CrmResolver;
  private readonly tenantId: string;
  private readonly id: string;
  constructor(r: CrmResolver, tenantId: string, integrationId: string) {
    this.r = r;
    this.tenantId = tenantId;
    this.id = integrationId;
  }
  async tokenSet(): Promise<TokenSet> {
    if (this.cache && this.cache.until > Date.now()) return this.cache.set;
    const i = await this.r.cfg.db.read(this.tenantId, (q) => getIntegration(q, this.tenantId, this.id));
    if (!i?.secret || i.row.status === "disconnected")
      throw new ConnectorError("CRM connection removed; reconnect the CRM", false, 401, { code: "AUTH" });
    const set = await this.r.cfg.keyring.open<TokenSet>(this.tenantId, SECRET_PURPOSE, this.id, i.secret);
    this.cache = { set, until: Date.now() + 30_000 };
    return set;
  }
  async get() {
    const set = await this.tokenSet();
    if (set.refreshToken && set.expiresAt && Date.parse(set.expiresAt) - Date.now() < 60_000)
      return this.refresh(set.accessToken);
    return set.accessToken;
  }
  async refresh(rejected?: string): Promise<string> {
    const db = this.r.cfg.db;
    // compare with the token the CRM actually rejected
    const known = rejected ?? this.cache?.set.accessToken;
    this.cache = null;
    try {
      return await db.command(
        { tenantId: this.tenantId, actor: { type: "system", id: "token-refresh" } },
        async (tx) => {
          const row = (
            await tx.q(
              "select kind, auth_kind, secret, config from integration where tenant_id = $1 and id = $2 for update",
              [this.tenantId, this.id],
            )
          ).rows[0];
          if (!row?.secret)
            throw new ConnectorError("CRM connection removed; reconnect the CRM", false, 401, { code: "AUTH" });
          const cur = await this.r.cfg.keyring.open<TokenSet>(
            this.tenantId,
            SECRET_PURPOSE,
            this.id,
            row.secret,
            tx.client,
          );
          // another worker refreshed while we waited for the lock
          if (known && cur.accessToken !== known) {
            this.cache = { set: cur, until: Date.now() + 30_000 };
            return cur.accessToken;
          }
          if (row.auth_kind !== "oauth" || !cur.refreshToken)
            throw new ConnectorError(
              "the CRM rejected the token and it cannot be refreshed; reconnect the CRM",
              false,
              401,
              { code: "AUTH" },
            );
          const flow = this.r.oauthFlow(row.kind, row.config?.loginUrl);
          if (!flow)
            throw new ConnectorError(`OAuth for ${row.kind} is not configured on this server`, false, 401, {
              code: "AUTH",
            });
          const next = await flow.refresh(cur.refreshToken);
          // a refresh may not move the integration to another Salesforce host
          if (next.instanceUrl && cur.instanceUrl && new URL(next.instanceUrl).host !== new URL(cur.instanceUrl).host) {
            throw new ConnectorError(
              "the CRM token refresh returned another instance host; reconnect the CRM",
              false,
              401,
              { code: "BAD_HOST" },
            );
          }
          const merged: TokenSet = { ...cur, ...next, refreshToken: next.refreshToken ?? cur.refreshToken };
          await tx.q(
            "update integration set secret = $3, token_expires_at = $4, instance_url = coalesce($5, instance_url), updated_at = now() where tenant_id = $1 and id = $2",
            [
              this.tenantId,
              this.id,
              await this.r.cfg.keyring.seal(this.tenantId, SECRET_PURPOSE, this.id, merged, tx.client),
              merged.expiresAt ?? null,
              merged.instanceUrl ?? null,
            ],
          );
          await tx.audit("integration.token_refreshed", "integration", this.id, {
            expiresAt: merged.expiresAt ?? null,
          });
          this.cache = { set: merged, until: Date.now() + 30_000 };
          return merged.accessToken;
        },
      );
    } catch (e) {
      if (e instanceof ConnectorError && !e.retryable && (e.status === 400 || e.status === 401)) {
        // invalid_grant etc.: the admin has to reconnect; leads go to the error queue meanwhile
        await db
          .command({ tenantId: this.tenantId, actor: { type: "system", id: "token-refresh" } }, async (tx) => {
            await tx.q(
              "update integration set status = 'error', last_error = $3, updated_at = now() where tenant_id = $1 and id = $2 and status = 'active'",
              [this.tenantId, this.id, e.message.slice(0, 500)],
            );
            await tx.audit("integration.auth_failed", "integration", this.id, { code: e.code ?? null });
          })
          .catch((err) =>
            log("warn", "marking the integration as failed did not work", {
              integrationId: this.id,
              error: String(err),
            }),
          );
        log("warn", "crm token refresh failed", { integrationId: this.id, code: e.code });
        throw new ConnectorError(`CRM authorization failed (${e.code ?? e.status}); reconnect the CRM`, false, 401, {
          code: "AUTH",
        });
      }
      throw e;
    }
  }
}
