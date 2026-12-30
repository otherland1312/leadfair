// @relation(REQ-F-002, REQ-F-003, REQ-F-004, REQ-F-064, REQ-F-066, scope=file)
// CRM out API: integrations + OAuth, schema discovery and the mapping API with
// templates, dry-run and activation, the human review queue (SPEC-15), the sync
// error queue, and XLSX / vCard exports. The admin UI comes later.
// Credentials never leave the server: responses carry integration metadata only.
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { Db, Tx } from "@leadfair/db";
import { ContactFields, MappingDoc, type Lead } from "@leadfair/domain";
import {
  ConnectorError,
  compatibleTargets,
  dryRun,
  mapLead,
  redactText,
  sourceType,
  type CanonicalLead,
  type CrmConnector,
  type RemoteSchema,
  type TokenSet,
} from "@leadfair/connector-sdk";
import type { JobRunner } from "@leadfair/jobs";
import { inEventScope, readsOwnLeadsOnly, visibleEvents, type Action } from "@leadfair/policy";
import { log } from "../obs/log.ts";
import type { Principal } from "../auth/principal.ts";
import {
  SECRET_PURPOSE,
  crmRecordUrl,
  defaultMapping,
  effectiveMapping,
  templateFor,
  templatesOf,
  type CrmResolver,
} from "./resolver.ts";
import { onHealthy } from "./incidents.ts";
import { historySentences, type SyncedEntry } from "./history.ts";
import { closestValue } from "./suggest.ts";
import { registerRoutingRoutes } from "../routing/routes.ts";
import { exportTable, toCsv, toVcf, toXlsx, withConversation, type ExportEvent } from "../export.ts";
import { JOB_CRM_BACKFILL, contactBasis, enqueueSync, toCanonical } from "../jobs/pipeline.ts";
import { stampAbove } from "../sync/clock.ts";
import * as repo from "../repo.ts";
import { exportView } from "../privacy/works-council.ts";
import { mergeContacts } from "./entities.ts";
import { tenantRatingValues } from "../rating.ts";
import {
  activeMapping,
  cachedSchema,
  getIntegration,
  listIntegrations,
  saveMapping,
  storeSchema,
  type IntegrationRow,
} from "./store.ts";
import type { App, Ctx } from "../http/index.ts";

export interface RouteHelpers {
  need: (c: Ctx, action: Action, resource?: { eventId?: string }) => Principal;
  body: <T extends z.ZodType>(c: Ctx, schema: T) => Promise<z.infer<T>>;
  fail: (status: 400 | 401 | 403 | 404 | 409 | 422 | 502, error: string, extra?: Record<string, unknown>) => never;
  ctxOf: (c: Ctx, p: Principal) => { tenantId: string; actor: Principal["actor"]; requestId: string };
}
export interface CrmRouteDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  /** per principal / tenant export rate limit; throws 429 */
  exportLimit?: (c: Ctx, p: Principal) => void;
}

const b64url = (b: Buffer) => b.toString("base64url");
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const publicIntegration = (r: IntegrationRow) => {
  const { hasSecret, ...rest } = r;
  return { ...rest, connected: hasSecret };
};
/** error text stored on the integration or returned to the admin: redacted, bounded */
const safeText = (e: unknown) => redactText(String((e as Error)?.message ?? e)).slice(0, 500);

/** A demo lead for previews when the tenant has none yet. */
function sampleLead(): CanonicalLead {
  const now = new Date().toISOString();
  return {
    id: "00000000-0000-4000-8000-000000000000",
    contact: {
      firstName: "Erika",
      lastName: "Mustermann",
      email: "erika.mustermann@example.org",
      company: "Musterfirma GmbH",
      jobTitle: "Head of Purchasing",
      phone: "+49 511 1234567",
      website: "https://www.example.org",
      city: "Hannover",
      zip: "30159",
      country: "Germany",
    },
    answers: {},
    questions: [],
    lead: { source: "card", score: 75, capturedAt: now, capturedBy: "booth-1", completedAt: now },
    event: { id: "00000000-0000-4000-8000-000000000001", name: "Sample Messe" },
    consent: { marketingEmail: true, capturedAt: now, noticeVersion: "v1" },
    answerSummary: "",
    activityBody: "Sample lead (preview)",
  };
}

export function registerCrmRoutes(app: App, d: CrmRouteDeps, h: RouteHelpers) {
  const { db, jobs, crm } = d;
  const { need, body, fail, ctxOf } = h;

  async function integrationOf(c: Ctx, action: Action) {
    const p = need(c, action);
    const id = c.req.param("id")!;
    if (!repo.isUuid(id)) fail(404, "not found");
    const i = await db.read(p.tenantId, (q) => getIntegration(q, p.tenantId, id));
    if (!i) fail(404, "not found");
    return { p, i: i! };
  }

  /** questionnaire context for dry-runs: every question of the tenant's events (types, options) */
  const tenantQuestions = async (tenantId: string): Promise<CanonicalLead["questions"]> => {
    const evs = await db.read(tenantId, (q) => repo.listEvents(q, tenantId, null));
    const seen = new Map<string, CanonicalLead["questions"][number]>();
    for (const e of evs)
      for (const q of e.questionnaire.questions)
        if (!seen.has(q.id))
          seen.set(q.id, { id: q.id, label: q.label, type: q.type, ...(q.options ? { options: q.options } : {}) });
    return [...seen.values()];
  };

  /** dry-run context: the questions and the rating levels' CRM values of the tenant's events */
  const dryCtx = async (tenantId: string) => ({
    questions: await tenantQuestions(tenantId),
    ratingValues: await db.read(tenantId, (q) => tenantRatingValues(q, tenantId)),
  });

  const objectsOf = (doc: MappingDoc) => [...new Set([...doc.objects.map((o) => o.object), doc.activity.object])];

  async function schemaFor(
    tenantId: string,
    row: IntegrationRow,
    objects: string[],
    refresh = false,
  ): Promise<RemoteSchema> {
    const cached = refresh ? null : await db.read(tenantId, (q) => cachedSchema(q, tenantId, row.id));
    if (cached && objects.every((o) => cached.objects.some((x) => x.name === o))) return cached;
    const s = await crm.connector(tenantId, row).describe(objects);
    await db.command({ tenantId, actor: { type: "system", id: "schema-discovery" } }, (tx) =>
      storeSchema(tx, row.id, s),
    );
    return s;
  }

  const crmFail = (e: unknown): never => {
    if (e instanceof ConnectorError)
      fail(502, "crm_error", {
        message: safeText(e),
        code: e.code ?? null,
        retryable: e.retryable,
        details: e.details.map((d) => ({ ...d, message: redactText(d.message) })),
      });
    throw e;
  };

  // @relation(REQ-F-003, scope=range_start)
  /** Shared tail of every connect: discovery, default mapping, status, backfill. */
  async function activate(c: Ctx, p: Principal, integrationId: string, mode?: string) {
    const i = (await db.read(p.tenantId, (q) => getIntegration(q, p.tenantId, integrationId)))!;
    const connector = crm.connector(p.tenantId, i.row);
    // connector-specific setup after a connect (HubSpot: the external-id and conversation properties)
    const ensured: unknown =
      (await crm
        .definition(i.row.kind)
        .prepare?.(connector)
        .catch(() => null)) ?? null;
    const template = templateFor(i.row.kind, mode ?? i.row.config.mode);
    const t0 = Date.now();
    const schema = await connector.describe(objectsOf(template)).catch(crmFail);
    const discoveryMs = Date.now() - t0;
    const doc = defaultMapping(i.row.kind, mode ?? i.row.config.mode, schema);
    const check = dryRun(doc, schema, undefined, await dryCtx(p.tenantId));
    // a replaced connection is revoked at the CRM (outside any transaction) and its sealed tokens removed below
    const old = await db.read(
      p.tenantId,
      async (q) =>
        (
          await q.query(
            "select id, kind, auth_kind, secret, config from integration where tenant_id = $1 and id <> $2 and status in ('active', 'error')",
            [p.tenantId, integrationId],
          )
        ).rows,
    );
    for (const o of old) {
      if (!o.secret || o.auth_kind !== "oauth") continue;
      const set = await crm.cfg.keyring.open<TokenSet>(p.tenantId, SECRET_PURPOSE, o.id, o.secret).catch(() => null);
      const flow = crm.oauthFlow(o.kind, o.config?.loginUrl);
      if (set && flow?.revoke)
        await flow
          .revoke(set.refreshToken ?? set.accessToken)
          .catch(() => log("warn", "token revoke failed", { integrationId: o.id }));
    }
    const out = await db.command(ctxOf(c, p), async (tx) => {
      await storeSchema(tx, integrationId, schema);
      // one CRM target per tenant: a new connection replaces the previous one
      const replaced = (
        await tx.q(
          "update integration set status = 'disconnected', secret = null, updated_at = now() where tenant_id = $1 and id <> $2 and status in ('active', 'error') returning id",
          [p.tenantId, integrationId],
        )
      ).rows.map((r) => r.id);
      await tx.q(
        "update integration set status = 'active', connected_at = now(), last_error = null, config = config || $3, updated_at = now() where tenant_id = $1 and id = $2",
        [p.tenantId, integrationId, { mode: doc.mode }],
      );
      const version = await saveMapping(tx, integrationId, doc, { activate: check.ok });
      await tx.audit("integration.connected", "integration", integrationId, {
        kind: i.row.kind,
        authKind: i.row.authKind,
        accountId: i.row.accountId,
        mode: doc.mode,
        mappingVersion: version,
        mappingActive: check.ok,
        replaced,
        discoveryMs,
        externalIdFields: doc.objects.map((o) => o.externalIdField ?? null),
      });
      if (check.ok)
        await jobs.enqueue(
          tx.client,
          JOB_CRM_BACKFILL,
          { tenantId: p.tenantId, traceId: c.get("traceId") as string },
          { jobKey: `backfill:${p.tenantId}`, queue: `backfill:${p.tenantId}` },
        );
      // @relation(US-337, scope=range_start)
      // A reconnect ends an open outage incident; its paused leads are sent now
      if (check.ok) await onHealthy(tx, jobs, integrationId);
      // @relation(US-337, scope=range_end)
      return { version };
    });
    const fresh = (await db.read(p.tenantId, (q) => getIntegration(q, p.tenantId, integrationId)))!;
    return {
      integration: publicIntegration(fresh.row),
      mapping: { version: out.version, active: check.ok, issues: check.issues },
      discoveryMs,
      ...(ensured ? { externalIdProperty: ensured } : {}),
    };
  }
  // @relation(REQ-F-003, scope=range_end)

  // ---------------------------------------------------------------- integrations
  app.get("/api/integrations", async (c) => {
    const p = need(c, "integration.read");
    return c.json((await db.read(p.tenantId, (q) => listIntegrations(q, p.tenantId))).map(publicIntegration));
  });

  /** the CRMs this server can connect to, and how (the console builds its connect dialog from this) */
  app.get("/api/crm/connectors", (c) => {
    need(c, "integration.read");
    return c.json(
      crm.registry.list().map((d) => ({
        kind: d.kind,
        displayName: d.displayName,
        modes: Object.keys(d.templates),
        defaultMode: d.defaultMode,
        oauth: !!crm.oauthFlow(d.kind),
        privateAppTokens: !!d.privateAppTokens,
        loginUrl: d.loginUrl ? { default: d.loginUrl.default, allowed: d.loginUrl.allowed } : null,
      })),
    );
  });

  app.post("/api/integrations", async (c) => {
    const p = need(c, "integration.manage");
    const b = await body(c, IntegrationCreateBody);
    const def = crm.registry.get(b.kind);
    if (!def) return fail(400, "unknown CRM kind", { kinds: crm.registry.kinds() });
    if (b.mode && !def.templates[b.mode]) fail(400, "unknown mode", { modes: Object.keys(def.templates) });
    if (b.loginUrl) {
      const hosts = def.loginUrl ?? fail(400, `${def.displayName} takes no loginUrl`);
      try {
        hosts.check(b.loginUrl);
      } catch {
        fail(400, `loginUrl must be ${hosts.allowed}`);
      }
    }
    const name = b.name ?? def.displayName;
    if (b.auth === "private_app") {
      if (!def.privateAppTokens || !b.token)
        fail(400, "private_app needs a CRM that accepts private-app tokens (hubspot) and a token");
      const id = await db.command(ctxOf(c, p), async (tx) => {
        const row = (
          await tx.q(
            "insert into integration (tenant_id, kind, auth_kind, status, name, config, created_by) values ($1, $2, 'private_app', 'pending', $3, $4, $5) returning id",
            [p.tenantId, b.kind, name, { mode: b.mode ?? def.defaultMode }, p.ref],
          )
        ).rows[0];
        const sealed = await crm.cfg.keyring.seal(
          p.tenantId,
          SECRET_PURPOSE,
          row.id,
          { accessToken: b.token! } satisfies TokenSet,
          tx.client,
        );
        await tx.q("update integration set secret = $3 where tenant_id = $1 and id = $2", [p.tenantId, row.id, sealed]);
        await tx.audit("integration.created", "integration", row.id, { kind: b.kind, authKind: "private_app" });
        return row.id as string;
      });
      try {
        return c.json(await activate(c, p, id, b.mode), 201);
      } catch (e) {
        await db.command(ctxOf(c, p), (tx) =>
          tx.q(
            "update integration set status = 'error', last_error = $3, updated_at = now() where tenant_id = $1 and id = $2",
            [p.tenantId, id, safeText(e)],
          ),
        );
        throw e;
      }
    }
    let flow;
    try {
      flow = crm.oauthFlow(b.kind, b.loginUrl);
    } catch (e) {
      return fail(400, "invalid login host", { message: safeText(e) });
    }
    if (!flow)
      return c.json(
        {
          error: "oauth_not_configured",
          message: `set ${b.kind.toUpperCase()}_CLIENT_ID / _CLIENT_SECRET / OAUTH_REDIRECT_URI (README)`,
        },
        501,
      );
    const nonce = b64url(randomBytes(32));
    const verifier = b64url(randomBytes(48));
    const challenge = b64url(createHash("sha256").update(verifier).digest());
    const integrationId = await db.command(ctxOf(c, p), async (tx) => {
      // abandoned flows (sealed PKCE verifiers) do not pile up
      await tx.q("delete from oauth_state where tenant_id = $1 and expires_at < now() - interval '1 hour'", [
        p.tenantId,
      ]);
      const row = (
        await tx.q(
          "insert into integration (tenant_id, kind, auth_kind, status, name, config, created_by) values ($1, $2, 'oauth', 'pending', $3, $4, $5) returning id",
          [
            p.tenantId,
            b.kind,
            name,
            { ...(b.mode ? { mode: b.mode } : {}), ...(b.loginUrl ? { loginUrl: b.loginUrl } : {}) },
            p.ref,
          ],
        )
      ).rows[0];
      const sealed = await crm.cfg.keyring.seal(p.tenantId, "oauth.verifier", sha(nonce), verifier, tx.client);
      await tx.q(
        "insert into oauth_state (tenant_id, nonce_hash, integration_id, code_verifier, created_by, expires_at) values ($1, $2, $3, $4, $5, now() + interval '10 minutes')",
        [p.tenantId, sha(nonce), row.id, sealed, p.ref],
      );
      await tx.audit("integration.oauth_started", "integration", row.id, { kind: b.kind });
      return row.id as string;
    });
    return c.json(
      { integrationId, state: nonce, authorizeUrl: flow.authorizeUrl({ state: nonce, codeChallenge: challenge }) },
      201,
    );
  });

  // The CRM redirects the admin's browser to the dashboard with ?code&state; the dashboard posts them here.
  app.post("/api/integrations/oauth/complete", async (c) => {
    const p = need(c, "integration.manage");
    const b = await body(c, OAuthCompleteBody);
    const st = await db.command(ctxOf(c, p), async (tx) => {
      // only the user who started the flow can use (and so burn) its state
      const r = (
        await tx.q(
          "update oauth_state set used_at = now() where tenant_id = $1 and nonce_hash = $2 and created_by = $3 and used_at is null and expires_at > now() returning integration_id, created_by, code_verifier",
          [p.tenantId, sha(b.state), p.ref],
        )
      ).rows[0];
      if (!r) {
        const other = (
          await tx.q(
            "select 1 from oauth_state where tenant_id = $1 and nonce_hash = $2 and created_by <> $3 and used_at is null and expires_at > now()",
            [p.tenantId, sha(b.state), p.ref],
          )
        ).rowCount;
        return other ? "foreign" : null;
      }
      return {
        integrationId: r.integration_id as string,
        createdBy: r.created_by as string,
        verifier: await crm.cfg.keyring.open<string>(
          p.tenantId,
          "oauth.verifier",
          sha(b.state),
          r.code_verifier,
          tx.client,
        ),
      };
    });
    if (st === "foreign") return fail(403, "the OAuth flow was started by another user");
    if (!st) fail(409, "unknown, expired or used state");
    const state = st as { integrationId: string; createdBy: string; verifier: string };
    const i = (await db.read(p.tenantId, (q) => getIntegration(q, p.tenantId, state.integrationId)))!;
    const flow = crm.oauthFlow(i.row.kind, i.row.config.loginUrl)!;
    let set: TokenSet;
    try {
      set = await flow.exchange(b.code, state.verifier);
    } catch (e) {
      await db.command(ctxOf(c, p), (tx) =>
        tx.q(
          "update integration set status = 'error', last_error = $3, updated_at = now() where tenant_id = $1 and id = $2",
          [p.tenantId, i.row.id, safeText(e)],
        ),
      );
      return c.json(
        { error: "oauth_failed", code: e instanceof ConnectorError ? (e.code ?? null) : null, message: safeText(e) },
        400,
      );
    }
    await db.command(ctxOf(c, p), async (tx) => {
      const sealed = await crm.cfg.keyring.seal(p.tenantId, SECRET_PURPOSE, i.row.id, set, tx.client);
      await tx.q(
        "update integration set secret = $3, account_id = $4, instance_url = $5, scopes = $6, token_expires_at = $7, updated_at = now() where tenant_id = $1 and id = $2",
        [
          p.tenantId,
          i.row.id,
          sealed,
          set.accountId ?? null,
          set.instanceUrl ?? null,
          set.scopes ?? null,
          set.expiresAt ?? null,
        ],
      );
      await tx.audit("integration.authorized", "integration", i.row.id, {
        accountId: set.accountId ?? null,
        scopes: set.scopes ?? [],
      });
    });
    return c.json(await activate(c, p, i.row.id));
  });

  app.get("/api/integrations/:id", async (c) => {
    const { i } = await integrationOf(c, "integration.read");
    return c.json(publicIntegration(i.row));
  });

  app.delete("/api/integrations/:id", async (c) => {
    const { p, i } = await integrationOf(c, "integration.manage");
    if (i.secret && i.row.authKind === "oauth") {
      const set = await crm.cfg.keyring
        .open<TokenSet>(p.tenantId, SECRET_PURPOSE, i.row.id, i.secret)
        .catch(() => null);
      const flow = crm.oauthFlow(i.row.kind, i.row.config.loginUrl);
      if (set && flow?.revoke) await flow.revoke(set.refreshToken ?? set.accessToken).catch(() => {});
    }
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "update integration set status = 'disconnected', secret = null, updated_at = now() where tenant_id = $1 and id = $2",
        [p.tenantId, i.row.id],
      );
      await tx.audit("integration.disconnected", "integration", i.row.id, { kind: i.row.kind });
    });
    return c.json({ id: i.row.id, status: "disconnected" });
  });

  // @relation(REQ-F-002, scope=range_start)
  // acceptance: field list loads, a test record is written and read back (then removed).
  app.post("/api/integrations/:id/test", async (c) => {
    const { p, i } = await integrationOf(c, "integration.manage");
    if (i.row.status !== "active") fail(409, "integration is not active");
    const connector: CrmConnector = crm.connector(p.tenantId, i.row);
    const doc =
      (await db.read(p.tenantId, (q) => activeMapping(q, p.tenantId, i.row.id)))?.doc ??
      templateFor(i.row.kind, i.row.config.mode);
    try {
      const t0 = Date.now();
      const schema = await schemaFor(p.tenantId, i.row, objectsOf(doc), true);
      const discoveryMs = Date.now() - t0;
      const sample = sampleLead();
      const marker = b64url(randomBytes(6)).toLowerCase();
      sample.contact = {
        ...sample.contact,
        email: `leadfair-test-${marker}@example.org`,
        lastName: `leadfair Test ${marker}`,
      };
      const person = mapLead(effectiveMapping(doc, schema), sample, schema).person;
      const ref = await connector.create(person.object, person.fields);
      const back = await connector.get(ref.object, ref.id, Object.keys(person.fields));
      await connector.archive(ref.object, ref.id);
      const ok =
        Boolean(back) &&
        Object.entries(person.fields).every(
          ([k, v]) =>
            String(back!.fields[k] ?? "").toLowerCase() === String(v).toLowerCase() ||
            k.toLowerCase().includes("phone"),
        );
      await db.command(ctxOf(c, p), (tx) =>
        tx.audit("integration.tested", "integration", i.row.id, { ok, discoveryMs, object: ref.object }),
      );
      return c.json({
        ok,
        discoveryMs,
        objects: schema.objects.map((o) => ({ name: o.name, fields: o.fields.length })),
        roundTrip: { object: ref.object, created: ref.id, readBack: Boolean(back), archived: true },
      });
    } catch (e) {
      return crmFail(e);
    }
  });
  // @relation(REQ-F-002, scope=range_end)

  app.get("/api/integrations/:id/schema", async (c) => {
    const { p, i } = await integrationOf(c, "integration.read");
    const doc =
      (await db.read(p.tenantId, (q) => activeMapping(q, p.tenantId, i.row.id)))?.doc ??
      templateFor(i.row.kind, i.row.config.mode);
    const extra = (c.req.query("objects") ?? "").split(",").filter((o) => /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(o));
    const t0 = Date.now();
    const s = await schemaFor(
      p.tenantId,
      i.row,
      [...new Set([...objectsOf(doc), ...extra])],
      c.req.query("refresh") === "1",
    ).catch(crmFail);
    return c.json({ ...s, ms: Date.now() - t0 });
  });

  app.get("/api/integrations/:id/templates", async (c) => {
    const { i } = await integrationOf(c, "integration.read");
    return c.json(Object.keys(templatesOf(i.row.kind)).map((mode) => ({ mode, doc: templateFor(i.row.kind, mode) })));
  });

  // Mapping UI helper: which remote fields can a source (contact field, questionnaire answer) go to?
  app.get("/api/integrations/:id/targets", async (c) => {
    const { p, i } = await integrationOf(c, "integration.read");
    const source = c.req.query("source") ?? "";
    const object = c.req.query("object") ?? "";
    const eventId = c.req.query("event");
    if (!/^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(object)) fail(400, "object required");
    if (
      !MappingDoc.safeParse({
        schemaVersion: 1,
        crm: "fake",
        mode: "lead",
        objects: [{ role: "person", object: "x", fields: [{ target: "x", source }] }],
        activity: { object: "x" },
      }).success
    )
      fail(400, "unknown source path");
    const ev =
      eventId && repo.isUuid(eventId) && inEventScope(p, eventId)
        ? await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, eventId))
        : null;
    const s = await schemaFor(p.tenantId, i.row, [object]).catch(crmFail);
    const so = s.objects.find((o) => o.name === object);
    if (!so) fail(404, "object not found in the CRM");
    const st = sourceType({ source, transforms: [] }, ev?.questionnaire.questions ?? []);
    return c.json({ source, sourceType: st, object, targets: compatibleTargets(st, so!.fields) });
  });

  app.get("/api/integrations/:id/mappings", async (c) => {
    const { p, i } = await integrationOf(c, "integration.read");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select version, status, doc, created_by, created_at, activated_by, activated_at from crm_mapping where tenant_id = $1 and integration_id = $2 order by version desc",
        [p.tenantId, i.row.id],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        version: x.version,
        status: x.status,
        mode: x.doc.mode,
        createdBy: x.created_by,
        createdAt: x.created_at,
        activatedBy: x.activated_by,
        activatedAt: x.activated_at,
      })),
    );
  });

  app.post("/api/integrations/:id/mappings", async (c) => {
    const { p, i } = await integrationOf(c, "integration.manage");
    const b = await body(c, MappingDraftBody);
    const doc = "template" in b ? templateFor(i.row.kind, b.template) : b.doc;
    if (doc.crm !== i.row.kind) fail(400, `mapping is for ${doc.crm}, integration is ${i.row.kind}`);
    const s = await schemaFor(p.tenantId, i.row, objectsOf(doc)).catch(crmFail);
    const effective = "template" in b ? effectiveMapping(doc, s) : doc;
    const version = await db.command(ctxOf(c, p), (tx) => saveMapping(tx, i.row.id, effective, { activate: false }));
    return c.json({ version, status: "draft", dryRun: dryRun(effective, s, undefined, await dryCtx(p.tenantId)) }, 201);
  });

  async function mappingVersion(c: Ctx, action: Action) {
    const { p, i } = await integrationOf(c, action);
    const v = Number(c.req.param("version"));
    if (!Number.isInteger(v) || v < 1) fail(404, "not found");
    const r = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select version, status, doc from crm_mapping where tenant_id = $1 and integration_id = $2 and version = $3",
          [p.tenantId, i.row.id, v],
        ),
      )
    ).rows[0];
    if (!r) fail(404, "not found");
    return { p, i, version: v, status: r.status as string, doc: MappingDoc.parse(r.doc) };
  }

  app.get("/api/integrations/:id/mappings/:version", async (c) => {
    const m = await mappingVersion(c, "integration.read");
    return c.json({ version: m.version, status: m.status, doc: m.doc });
  });

  // @relation(REQ-F-004, scope=range_start)
  // dry-run: per-field issues + the exact payloads for a sample (or a given) lead
  app.post("/api/integrations/:id/mappings/:version/preview", async (c) => {
    const m = await mappingVersion(c, "integration.manage");
    const b = await body(c, z.object({ leadId: z.uuid().optional(), refresh: z.boolean().optional() }));
    let sample = sampleLead();
    if (b.leadId) {
      const got = await db.read(m.p.tenantId, async (q) => {
        const row = await repo.getLead(q, m.p.tenantId, b.leadId!);
        return row ? { row, ev: await repo.getEvent(q, m.p.tenantId, row.eventId) } : null;
      });
      if (!got?.ev || !inEventScope(m.p, got.row.eventId)) fail(404, "lead not found");
      sample = toCanonical(got!.ev!, got!.row.lead);
    }
    const s = await schemaFor(m.p.tenantId, m.i.row, objectsOf(m.doc), b.refresh).catch(crmFail);
    return c.json(dryRun(m.doc, s, sample, await dryCtx(m.p.tenantId)));
  });
  // @relation(REQ-F-004, scope=range_end)

  app.post("/api/integrations/:id/mappings/:version/activate", async (c) => {
    const m = await mappingVersion(c, "integration.manage");
    if (m.status === "active") return c.json({ version: m.version, status: "active" });
    const s = await schemaFor(m.p.tenantId, m.i.row, objectsOf(m.doc), true).catch(crmFail);
    const r = dryRun(m.doc, s, undefined, await dryCtx(m.p.tenantId));
    if (!r.ok) fail(422, "mapping_invalid", { issues: r.issues });
    await db.command(ctxOf(c, m.p), async (tx) => {
      await tx.q(
        "update crm_mapping set status = 'retired' where tenant_id = $1 and integration_id = $2 and status = 'active'",
        [m.p.tenantId, m.i.row.id],
      );
      await tx.q(
        "update crm_mapping set status = 'active', activated_by = $4, activated_at = now() where tenant_id = $1 and integration_id = $2 and version = $3",
        [m.p.tenantId, m.i.row.id, m.version, m.p.ref],
      );
      await tx.audit("mapping.activated", "crm_mapping", `${m.i.row.id}:${m.version}`, {
        version: m.version,
        warnings: r.issues.length,
      });
    });
    return c.json({ version: m.version, status: "active", warnings: r.issues });
  });

  // push every lead captured before the CRM was connected (batched)
  app.post("/api/integrations/:id/backfill", async (c) => {
    const { p, i } = await integrationOf(c, "integration.manage");
    if (i.row.status !== "active") fail(409, "integration is not active");
    await db.command(ctxOf(c, p), async (tx) => {
      await jobs.enqueue(
        tx.client,
        JOB_CRM_BACKFILL,
        { tenantId: p.tenantId, traceId: c.get("traceId") as string },
        { jobKey: `backfill:${p.tenantId}`, queue: `backfill:${p.tenantId}` },
      );
      await tx.audit("crm.backfill_requested", "integration", i.row.id, {});
    });
    return c.json({ queued: true }, 202);
  });

  // ---------------------------------------------------------------- review queue (SPEC-15)
  const reviewJson = (r: any) => ({
    id: r.id,
    type: r.type,
    status: r.status,
    leadId: r.subject_id,
    eventId: r.event_id,
    confidence: r.confidence === null ? null : Number(r.confidence),
    proposal: r.proposal,
    lead: r.contact ? { contact: r.contact, capturedAt: r.captured_at } : undefined,
    createdBy: r.created_by,
    createdAt: new Date(r.created_at).toISOString(),
    decidedBy: r.decided_by,
    decidedAt: r.decided_at ? new Date(r.decided_at).toISOString() : null,
    decision: r.decision,
    reason: r.reason,
  });

  /**
   * a local candidate contact may come from events the viewer cannot see. Its values are shown
   * only when the viewer is in scope for every event of that contact; otherwise only score and
   * per-field match levels remain. Returns the candidate contact ids that are fully in scope.
   */
  async function scopeLocalCandidates(p: Principal, rows: any[]) {
    const visible = visibleEvents(p);
    const ids = [
      ...new Set(
        rows
          .filter((r) => r.type === "dedupe_local")
          .flatMap((r) => (r.proposal?.candidates ?? []).map((x: any) => x.contactId)),
      ),
    ];
    const inScope = new Set<string>();
    if (!ids.length) return inScope;
    const ev = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select le.contact_id, array_agg(distinct l.event_id) as events from lead_entity le join lead l on l.tenant_id = le.tenant_id and l.id = le.lead_id where le.tenant_id = $1 and le.contact_id = any($2) group by le.contact_id",
          [p.tenantId, ids],
        ),
      )
    ).rows;
    for (const id of ids) {
      const events: string[] = ev.find((x) => x.contact_id === id)?.events ?? [];
      if (visible === null || events.every((e) => visible.includes(e))) inScope.add(id);
    }
    for (const r of rows) {
      if (r.type !== "dedupe_local") continue;
      r.proposal = {
        ...r.proposal,
        candidates: (r.proposal?.candidates ?? []).map((x: any) =>
          inScope.has(x.contactId)
            ? x
            : {
                contactId: x.contactId,
                score: x.score,
                contributions: (x.contributions ?? []).map((k: any) => ({
                  field: k.field,
                  level: k.level,
                  weight: k.weight,
                })),
                fields: {},
                outOfScope: true,
              },
        ),
      };
    }
    return inScope;
  }

  app.get("/api/review-items", async (c) => {
    const p = need(c, "review.read");
    const type = c.req.query("type");
    const status = c.req.query("status") ?? "open";
    const eventId = c.req.query("event");
    if (type && !["dedupe_local", "dedupe_crm", "crm_changed"].includes(type)) fail(400, "unknown type");
    if (!["open", "approved", "merged", "rejected", "superseded", "all"].includes(status)) fail(400, "unknown status");
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId))) return c.json([]);
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select ri.*, l.contact, l.captured_at from review_item ri join lead l on l.tenant_id = ri.tenant_id and l.id = ri.subject_id
         where ri.tenant_id = $1 and l.deleted_at is null and ($2::text is null or ri.type = $2) and ($3 = 'all' or ri.status = $3) and ($4::uuid[] is null or ri.event_id = any($4)) and ($5::uuid is null or ri.event_id = $5)
         order by ri.created_at limit 500`,
        [p.tenantId, type ?? null, status, visibleEvents(p), eventId ?? null],
      ),
    );
    await scopeLocalCandidates(p, r.rows);
    return c.json(r.rows.map(reviewJson));
  });

  async function reviewItem(c: Ctx, action: Action) {
    const p = need(c, action);
    const id = c.req.param("id")!;
    if (!repo.isUuid(id)) fail(404, "not found");
    const r = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select ri.*, l.contact, l.captured_at from review_item ri join lead l on l.tenant_id = ri.tenant_id and l.id = ri.subject_id where ri.tenant_id = $1 and ri.id = $2 and l.deleted_at is null",
          [p.tenantId, id],
        ),
      )
    ).rows[0];
    if (!r || !inEventScope(p, r.event_id)) fail(404, "not found");
    const inScope = await scopeLocalCandidates(p, [r]);
    return { p, r, inScope };
  }

  app.get("/api/review-items/:id", async (c) => {
    const { r } = await reviewItem(c, "review.read");
    return c.json(reviewJson(r));
  });

  app.post("/api/review-items/:id/decision", async (c) => {
    const { p, r, inScope } = await reviewItem(c, "review.decide");
    const b = await body(c, ReviewItemDecisionBody);
    // four-eyes basics: nobody decides an item they created
    if (r.created_by?.type === p.actor.type && r.created_by?.id === p.actor.id)
      fail(403, "cannot decide an item you created");
    if (r.type === "crm_changed") return c.json(await decideCrmChanged(c, p, r, b.decision, b.reason));
    if (b.decision === "use_correction" || b.decision === "keep_crm")
      fail(400, "this decision is for CRM-changed items only");
    const cands: any[] = r.proposal?.candidates ?? [];
    const cand = b.candidateId ? cands.find((x) => (x.ref?.id ?? x.contactId) === b.candidateId) : cands[0];
    if (b.decision !== "reject" && !cand) fail(400, "unknown candidate");
    // merging changes a contact of other events: only with scope over all of them
    if (r.type === "dedupe_local" && b.decision !== "reject" && !inScope.has(cand.contactId))
      fail(403, "the candidate contact belongs to events outside your scope");
    const status = b.decision === "approve" ? "approved" : b.decision === "merge" ? "merged" : "rejected";
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const upd = await tx.q(
        "update review_item set status = $3, decision = $4, decided_by = $5, decided_at = now(), reason = $6, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2 and status = 'open'",
        [p.tenantId, r.id, status, b.decision, p.ref, b.reason ?? null],
      );
      if (!upd.rowCount) fail(409, "item is not open");
      const leadId = r.subject_id as string;
      if (r.type === "dedupe_crm") {
        const link = b.decision !== "reject";
        await tx.q(
          "insert into match_decision (tenant_id, lead_id, source, role, integration_key, candidate, score, decided_by, decision, reason, review_item_id, actor, basis) values ($1, $2, 'crm', $3, $4, $5, $6, 'human', $7, $8, $9, $10, $11)",
          [
            p.tenantId,
            leadId,
            r.proposal.role,
            r.proposal.integrationKey,
            link ? { ...cand.ref, ...(b.decision === "merge" ? { overwrite: b.fieldChoices ?? [] } : {}) } : null,
            link ? cand.score : null,
            link ? (b.decision === "merge" ? "merge" : "link") : "create",
            b.reason ?? null,
            r.id,
            p.ref,
            contactBasis(r.contact ?? {}), // bound to the contact data it was made on
          ],
        );
        const row = await repo.getLead(tx.client, p.tenantId, leadId);
        await tx.q(
          "update lead_sync set status = 'pending', reason = null where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'review'",
          [p.tenantId, leadId],
        );
        // @relation(REQ-NF-003, scope=range_start)
        // With review on, the clock starts at the decision
        if (row) await enqueueSync(jobs, tx, row.lead, row.traceId, { restartClock: true });
        // @relation(REQ-NF-003, scope=range_end)
      } else {
        if (b.decision === "reject") {
          for (const x of cands) {
            await tx.q(
              "insert into match_decision (tenant_id, lead_id, source, role, candidate, score, decided_by, decision, reason, review_item_id, actor) values ($1, $2, 'local', 'person', $3, $4, 'human', 'reject', $5, $6, $7)",
              [p.tenantId, leadId, { contactId: x.contactId }, x.score, b.reason ?? null, r.id, p.ref],
            );
          }
        } else {
          await mergeContacts(tx, r.proposal.contactId, cand.contactId, b.fieldChoices ?? []);
          await tx.q(
            "insert into match_decision (tenant_id, lead_id, source, role, candidate, score, decided_by, decision, reason, review_item_id, actor) values ($1, $2, 'local', 'person', $3, $4, 'human', 'merge', $5, $6, $7)",
            [p.tenantId, leadId, { contactId: cand.contactId }, cand.score, b.reason ?? null, r.id, p.ref],
          );
        }
      }
      await tx.audit("review.decided", "review_item", r.id, {
        type: r.type,
        decision: b.decision,
        leadId,
        candidate: cand ? (cand.ref ?? { contactId: cand.contactId }) : null,
        fieldChoices: b.fieldChoices ?? [],
      });
      return { id: r.id, status, decision: b.decision };
    });
    return c.json(out);
  });

  // @relation(REQ-F-064, scope=range_start)
  // ---------------------------------------------------------------- sync error queue
  app.get("/api/sync-errors", async (c) => {
    const p = need(c, "sync.read");
    const eventId = c.req.query("event");
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId))) return c.json([]);
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select l.id, l.event_id, l.contact, l.captured_at, s.reason, s.attempts, s.error_code, s.error_detail, s.integration_key, s.updated_at,
           (select coalesce(json_agg(x order by x.id desc), '[]') from (select a.id, a.at, a.outcome, a.message from sync_attempt a where a.tenant_id = l.tenant_id and a.lead_id = l.id order by a.id desc limit 3) x) as log
         from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id
         where s.tenant_id = $1 and s.target = 'crm' and s.status = 'error' and l.deleted_at is null and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
         order by s.updated_at desc limit 500`,
        [p.tenantId, visibleEvents(p), eventId ?? null],
      ),
    );
    const suggest = await suggestionsFor(p.tenantId, r.rows);
    return c.json(
      r.rows.map((x) => ({
        suggestion: suggest.get(x.id) ?? null,
        leadId: x.id,
        eventId: x.event_id,
        contact: {
          firstName: x.contact.firstName,
          lastName: x.contact.lastName,
          email: x.contact.email,
          company: x.contact.company,
        },
        capturedAt: new Date(x.captured_at).toISOString(),
        reason: x.reason,
        code: x.error_code,
        detail: x.error_detail,
        attempts: x.attempts,
        integration: x.integration_key,
        at: new Date(x.updated_at).toISOString(),
        log: (x.log ?? []).map((l: any) => ({ at: l.at, outcome: l.outcome, message: l.message })),
      })),
    );
  });
  // @relation(REQ-F-064, scope=range_end)

  // retry, optionally after editing the contact fields the CRM rejected
  app.post("/api/sync-errors/:leadId/retry", async (c) => {
    const p = need(c, "lead.sync_retry");
    const id = c.req.param("leadId");
    const b = await body(c, SyncErrorRetryBody);
    const row = repo.isUuid(id) ? await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id)) : null;
    if (!row || !inEventScope(p, row.eventId)) fail(404, "not found");
    if (b.contact && Object.keys(b.contact).length) need(c, "lead.update", { eventId: row!.eventId });
    const out = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q("select 1 from lead where tenant_id = $1 and id = $2 for update", [p.tenantId, id]);
      const s = await repo.getSync(tx.client, p.tenantId, id);
      if (s.status !== "error") fail(409, `lead is ${s.status}, not in the error queue`);
      let lead: Lead = row!.lead;
      const edited = Object.keys(b.contact ?? {});
      if (edited.length) {
        const contact = { ...lead.contact, ...b.contact };
        for (const k of edited)
          if ((contact as Record<string, string | undefined>)[k] === "")
            delete (contact as Record<string, string | undefined>)[k];
        // field clocks: the admin's fix is a person's write and orders after every clock on the row
        const clocks =
          (await tx.q("select field_hlc from lead where tenant_id = $1 and id = $2", [p.tenantId, id])).rows[0]
            ?.field_hlc ?? {};
        const stamp = stampAbove(clocks);
        const stamps = Object.fromEntries(edited.map((k) => [`contact.${k}`, stamp]));
        await tx.q(
          "update lead set contact = $3, field_hlc = field_hlc || $4::jsonb, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [p.tenantId, id, contact, JSON.stringify(stamps)],
        );
        await tx.audit("lead.edited", "lead", id, { fields: edited.sort(), via: "sync-error-queue" });
        lead = { ...lead, contact };
      }
      await repo.setSync(tx, id, { status: "pending" });
      if (edited.length) {
        // the edit must reach the CRM even when the person was already written: forget this
        // lead's committed person/organization steps (the push re-links via the known entity link)
        // and let the edited fields win over the CRM values (and over the local contact's)
        await tx.q(
          "update lead_sync set edited_fields = (select array_agg(distinct f) from unnest(coalesce(edited_fields, '{}') || $3::text[]) f) where tenant_id = $1 and lead_id = $2 and target = 'crm'",
          [p.tenantId, id, edited],
        );
        await tx.q("delete from crm_link where tenant_id = $1 and idem_key = any($2)", [
          p.tenantId,
          [`${id}:person`, `${id}:organization`],
        ]);
      }
      await tx.audit("lead.sync_retried", "lead", id, { previous: "error", edited });
      await enqueueSync(jobs, tx, lead, row!.traceId);
      return { id, sync: { status: "pending" as const }, edited };
    });
    return c.json(out);
  });

  app.post("/api/sync-errors/retry-all", async (c) => {
    const p = need(c, "lead.sync_retry");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q(
        `update lead_sync s set status = 'pending' from lead l where s.tenant_id = $1 and s.target = 'crm' and s.status = 'error' and l.tenant_id = s.tenant_id and l.id = s.lead_id and ($2::uuid[] is null or l.event_id = any($2)) returning s.lead_id`,
        [p.tenantId, visibleEvents(p)],
      );
      if (r.rowCount)
        await jobs.enqueue(
          tx.client,
          JOB_CRM_BACKFILL,
          { tenantId: p.tenantId, traceId: c.get("traceId") as string },
          { jobKey: `backfill:${p.tenantId}`, queue: `backfill:${p.tenantId}` },
        );
      await tx.audit("lead.sync_retried_all", "lead", "*", { count: r.rowCount ?? 0 });
      return r.rowCount ?? 0;
    });
    return c.json({ queued: n }, 202);
  });

  // @relation(US-205b, scope=range_start)
  // ---------------------------------------------------------------- CRM changed since
  async function decideCrmChanged(c: Ctx, p: Principal, r: any, decision: string, reason?: string) {
    const use = decision === "approve" || decision === "use_correction";
    // overwriting a CRM value is the CRM admin's call; keeping it may be decided by sync roles
    need(c, use ? "integration.manage" : "lead.sync_retry", { eventId: r.event_id });
    const conflicts: { target: string; fields: string[] }[] = r.proposal?.conflicts ?? [];
    return db.command(ctxOf(c, p), async (tx) => {
      const upd = await tx.q(
        "update review_item set status = $3, decision = $4, decided_by = $5, decided_at = now(), reason = $6, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2 and status = 'open'",
        [p.tenantId, r.id, use ? "approved" : "rejected", use ? "use_correction" : "keep_crm", p.ref, reason ?? null],
      );
      if (!upd.rowCount) fail(409, "item is not open");
      const leadId = r.subject_id as string;
      if (use) {
        // the correction wins once: forced targets are overwritten without the guard
        const targets = conflicts.map((x) => x.target);
        const fields = [...new Set(conflicts.flatMap((x) => x.fields ?? []))];
        await tx.q(
          "update lead_sync set status = 'pending', reason = null, force_fields = $3, edited_fields = (select array_agg(distinct f) from unnest(coalesce(edited_fields, '{}') || $4::text[]) f) where tenant_id = $1 and lead_id = $2 and target = 'crm'",
          [p.tenantId, leadId, targets, fields],
        );
        await tx.q("delete from crm_link where tenant_id = $1 and idem_key = any($2)", [
          p.tenantId,
          [`${leadId}:person`, `${leadId}:organization`],
        ]);
        const row = await repo.getLead(tx.client, p.tenantId, leadId);
        if (row) await enqueueSync(jobs, tx, row.lead, row.traceId);
      } else {
        await tx.q(
          "update lead_sync set reason = null where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'synced'",
          [p.tenantId, leadId],
        );
      }
      await tx.audit("review.decided", "review_item", r.id, {
        type: "crm_changed",
        decision: use ? "use_correction" : "keep_crm",
        leadId,
        targets: conflicts.map((x) => x.target),
      });
      return {
        id: r.id as string,
        status: use ? "approved" : "rejected",
        decision: use ? "use_correction" : "keep_crm",
      };
    });
  }
  // @relation(US-205b, scope=range_end)

  // @relation(US-332-AC1, scope=range_start)
  // ---------------------------------------------------------------- error suggestions
  const PICKLIST_CODES = new Set(["INVALID_OR_NULL_FOR_RESTRICTED_PICKLIST", "INVALID_OPTION", "bad_picklist"]);
  // @relation(US-332-AC1, scope=range_end)
  /** sent value + closest valid picklist value per rejected lead, from the cached CRM schema */
  async function suggestionsFor(tenantId: string, rows: any[]) {
    const out = new Map<
      string,
      { field: string; label: string; object: string; sent: string; value: string; similar: number }
    >();
    const candidates = rows.filter((x) => PICKLIST_CODES.has(x.error_code) && x.integration_key);
    if (!candidates.length) return out;
    const keys = [...new Set(candidates.map((x) => x.integration_key as string))];
    const schemas = new Map<string, RemoteSchema | null>();
    for (const k of keys)
      schemas.set(
        k,
        repo.isUuid(k) ? await db.read(tenantId, (q) => cachedSchema(q, tenantId, k, Number.POSITIVE_INFINITY)) : null,
      );
    const groups = new Map<string, number>();
    const found: [string, { field: string; label: string; object: string; sent: string; value: string }, string][] = [];
    for (const x of candidates) {
      const d0 = x.error_detail?.details?.[0];
      const field = d0?.fields?.[0] as string | undefined;
      const sent = /:\s*([^:]+?)\s*$/.exec(String(d0?.message ?? x.reason ?? ""))?.[1];
      const schema = schemas.get(x.integration_key);
      if (!field || !sent || !schema) continue;
      const of = schema.objects.find((o) => o.fields.some((f) => f.name === field && f.picklist?.length));
      const value = of ? closestValue(sent, of.fields.find((f) => f.name === field)!.picklist!) : null;
      if (!of || !value) continue;
      const g = `${x.error_code}|${field}|${sent}`;
      groups.set(g, (groups.get(g) ?? 0) + 1);
      // the CRM's own label of the field ("Industry"), else its API name
      const label = of.fields.find((f) => f.name === field)?.label?.trim() || field;
      found.push([x.id, { field, label, object: of.name, sent, value }, g]);
    }
    for (const [id, s, g] of found) out.set(id, { ...s, similar: (groups.get(g) ?? 1) - 1 });
    return out;
  }

  // @relation(US-332, scope=range_start)
  /**
   * "Use and send": the chosen value replaces the rejected one for this lead, optionally for
   * every other lead in the queue with the same problem ("apply to N more"). Each is pushed again
   * through the journal, so nothing is written twice.
   */
  app.post("/api/sync-errors/:leadId/fix", async (c) => {
    const p = need(c, "lead.sync_retry");
    const id = c.req.param("leadId");
    const b = await body(c, SyncErrorFixBody);
    if (!repo.isUuid(id)) fail(404, "not found");
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select l.id, l.event_id, s.error_code, s.error_detail, s.reason, s.integration_key from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id
         where s.tenant_id = $1 and s.target = 'crm' and s.status = 'error' and l.deleted_at is null and ($2::uuid[] is null or l.event_id = any($2))`,
          [p.tenantId, visibleEvents(p)],
        ),
      )
    ).rows;
    const me = rows.find((x) => x.id === id);
    if (!me) fail(404, "not in the error queue");
    const sugg = await suggestionsFor(p.tenantId, rows);
    const mine = sugg.get(id);
    if (!mine || mine.field !== b.field) fail(422, "this error has no picklist suggestion for that field");
    const schema = await db.read(p.tenantId, (q) =>
      cachedSchema(q, p.tenantId, me.integration_key, Number.POSITIVE_INFINITY),
    );
    const allowed =
      schema?.objects.find((o) => o.name === mine!.object)?.fields.find((f) => f.name === b.field)?.picklist ?? [];
    if (!allowed.includes(b.value))
      fail(422, "not a valid value of this CRM picklist", { allowed: allowed.slice(0, 50) });
    const targets = b.applyToSimilar
      ? rows.filter((x) => {
          const s2 = sugg.get(x.id);
          return s2 && s2.field === mine!.field && s2.sent === mine!.sent && x.error_code === me.error_code;
        })
      : [me];
    const out = await db.command(ctxOf(c, p), async (tx) => {
      let queued = 0;
      for (const t of targets) {
        const u = await tx.q(
          "update lead_sync set status = 'pending', reason = null, field_overrides = coalesce(field_overrides, '{}'::jsonb) || jsonb_build_object($3::text, $4::text) where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'error'",
          [p.tenantId, t.id, b.field, b.value],
        );
        if (!u.rowCount) continue;
        const row = await repo.getLead(tx.client, p.tenantId, t.id);
        if (row) await enqueueSync(jobs, tx, row.lead, row.traceId);
        queued++;
      }
      await tx.audit("lead.sync_fixed", "lead", id, { field: b.field, value: b.value, applied: queued });
      return { queued, field: b.field, value: b.value };
    });
    return c.json(out);
  });
  // @relation(US-332, scope=range_end)

  // @relation(US-337, scope=range_start)
  // ---------------------------------------------------------------- outage incidents
  app.get("/api/crm/incidents", async (c) => {
    const p = need(c, "sync.read");
    const all = c.req.query("status") === "all";
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select * from crm_incident where tenant_id = $1 ${all ? "" : "and (closed_at is null or closed_at > now() - interval '1 day')"} order by opened_at desc limit 50`,
          [p.tenantId],
        ),
      )
    ).rows;
    return c.json(
      rows.map((x) => {
        const open = x.closed_at === null;
        const cause = x.cause === "auth" ? "The CRM refused our access (reconnect needed)" : "The CRM is not reachable";
        const since = new Date(x.started_at).toISOString();
        return {
          id: x.id,
          cause: x.cause,
          startedAt: since,
          openedAt: new Date(x.opened_at).toISOString(),
          closedAt: x.closed_at ? new Date(x.closed_at).toISOString() : null,
          pausedLeads: x.paused_leads,
          sentAfter: x.sent_after,
          reconnectMailSent: x.reconnect_mail_at !== null,
          banner: open
            ? `${cause} since ${since.slice(11, 16)} UTC. ${x.paused_leads} ${x.paused_leads === 1 ? "lead waits" : "leads wait"}; they are sent automatically.`
            : `${x.sent_after} ${x.sent_after === 1 ? "lead" : "leads"} sent after the outage.`,
        };
      }),
    );
  });
  // @relation(US-337, scope=range_end)

  // @relation(US-334, US-336, scope=range_start)
  // ---------------------------------------------------------------- CRM card of a lead
  app.get("/api/leads/:id/crm", async (c) => {
    const p = need(c, "lead.read");
    const id = c.req.param("id")!;
    const row = repo.isUuid(id) ? await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id)) : null;
    if (!row || !inEventScope(p, row.eventId) || (readsOwnLeadsOnly(p) && row.capturedByPrincipal !== p.ref))
      fail(404, "not found");
    const x = await db.read(p.tenantId, async (q) => ({
      s: (
        await q.query(
          "select status, reason, crm_id, crm_object, integration_key from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'",
          [p.tenantId, id],
        )
      ).rows[0],
      lat: (
        await q.query(
          "select extract(epoch from (synced_at - ready_at)) * 1000 as ms, coalesce(rate_limited_ms, 0) as rl from sync_latency where tenant_id = $1 and lead_id = $2 and synced_at is not null",
          [p.tenantId, id],
        )
      ).rows[0],
      ownerWarning:
        (
          await q.query(
            "select message from sync_attempt where tenant_id = $1 and lead_id = $2 and message like 'CRM owner not written%' and at > coalesce((select updated_at - interval '1 minute' from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'), '-infinity') order by id desc limit 1",
            [p.tenantId, id],
          )
        ).rows[0]?.message ?? null,
      log: (
        await q.query(
          "select ts as at, diff from audit_log where tenant_id = $1 and entity = 'lead' and entity_id = $2 and action = 'lead.synced' order by seq",
          [p.tenantId, id],
        )
      ).rows,
    }));
    const resolved = await crm.resolve(p.tenantId).catch(() => null);
    const live = resolved && !("blocked" in resolved) ? resolved : null;
    const deepLink =
      x.s?.crm_id && live && live.key === x.s.integration_key
        ? crmRecordUrl(live, { object: x.s.crm_object ?? "contact", id: x.s.crm_id }, live.instanceUrl)
        : null;
    const ms = x.lat ? Math.round(Number(x.lat.ms)) : null;
    return c.json({
      status: x.s?.status ?? "pending",
      reason: x.s?.reason ?? null,
      crm: live?.kind ?? null,
      deepLink,
      inCrmAfterMs: ms,
      inCrmAfterText:
        ms === null
          ? null
          : `in CRM after ${ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} s` : `${Math.round(ms / 60_000)} min`}`,
      crmRateLimitedMs: x.lat ? Number(x.lat.rl) : null,
      // why the routed owner is not the CRM owner (missing scope, no CRM user)
      ownerWarning: x.ownerWarning,
      history: historySentences(
        x.log.map((l: any) => ({ at: new Date(l.at).toISOString(), diff: l.diff ?? {} })) as SyncedEntry[],
        { company: row!.lead.contact.company ?? null },
      ),
    });
  });
  // @relation(US-334, US-336, scope=range_end)

  registerRoutingRoutes(app, { db, jobs }, h);

  // @relation(REQ-F-066, scope=range_start)
  // ---------------------------------------------------------------- exports
  async function exportData(c: Ctx) {
    const p = need(c, "lead.export");
    d.exportLimit?.(c, p); // per principal / tenant export rate limit
    const eventId = c.req.query("event");
    if (eventId && !repo.isUuid(eventId)) fail(400, "bad event id");
    if (eventId && !inEventScope(p, eventId)) fail(404, "not found");
    const { leads, events } = await db.read(p.tenantId, async (q) => {
      await q.query("select set_config('statement_timeout', '30s', true)"); // up to 10,000 rows; the role default is 5 s
      return {
        // derived marketing permission; no capturer while per-person statistics are off
        leads: await withConversation(
          q,
          p.tenantId,
          await exportView(
            q,
            p.tenantId,
            (await repo.listLeads(q, p.tenantId, { visible: visibleEvents(p), eventId })).map((l) => ({
              lead: l.lead,
              eventId: l.eventId,
              sync: l.sync,
            })),
          ),
        ), // rating, type, intention, owner, note log
        events: new Map<string, ExportEvent>(
          (await repo.listEvents(q, p.tenantId, visibleEvents(p))).map((e) => [e.id, e]),
        ),
      };
    });
    // never echo an unknown id into the audit log (it may be another tenant's)
    if (eventId && !events.has(eventId)) fail(404, "not found");
    return { p, eventId, leads, events };
  }
  // @relation(REQ-F-066, scope=range_end)
  const audited = (c: Ctx, p: Principal, eventId: string | undefined, format: string, count: number) =>
    db.command(ctxOf(c, p), (tx: Tx) => tx.audit("lead.exported", "lead", eventId ?? "*", { format, count }));

  // @relation(REQ-F-066, scope=range_start)
  // Exports on every plan, from the same rows: CSV, XLSX and vCard
  app.get("/api/leads.csv", async (c) => {
    const x = await exportData(c);
    const csv = toCsv(exportTable(x.leads, x.events));
    await audited(c, x.p, x.eventId, "csv", x.leads.length);
    c.header("content-type", "text/csv; charset=utf-8");
    c.header("content-disposition", `attachment; filename="leads.csv"`);
    return c.body(`\ufeff${csv}`);
  });
  // @relation(REQ-F-066, scope=range_end)

  app.get("/api/leads.xlsx", async (c) => {
    const x = await exportData(c);
    const buf = toXlsx(exportTable(x.leads, x.events));
    await audited(c, x.p, x.eventId, "xlsx", x.leads.length);
    c.header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    c.header("content-disposition", `attachment; filename="leads.xlsx"`);
    return c.body(new Uint8Array(buf));
  });

  app.get("/api/leads.vcf", async (c) => {
    const x = await exportData(c);
    await audited(c, x.p, x.eventId, "vcf", x.leads.length);
    c.header("content-type", "text/vcard; charset=utf-8");
    c.header("content-disposition", `attachment; filename="leads.vcf"`);
    return c.body(toVcf(x.leads, x.events));
  });
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/integrations */
export const IntegrationCreateBody = z.object({
  /** a registered connector kind (GET /api/crm/connectors lists them) */
  kind: z.string().regex(/^[a-z][a-z0-9_-]{1,31}$/),
  auth: z.enum(["oauth", "private_app"]),
  token: z.string().min(10).max(500).optional(),
  mode: z.string().max(40).optional(),
  name: z.string().trim().min(1).max(100).optional(),
  /** Salesforce: login host (sandbox: https://test.salesforce.com, or the org's My Domain) */
  loginUrl: z.url().optional(),
});
/** POST /api/integrations/oauth/complete */
export const OAuthCompleteBody = z.object({ state: z.string().min(20).max(200), code: z.string().min(1).max(2000) });
/** POST /api/integrations/:id/mappings */
export const MappingDraftBody = z.union([z.object({ template: z.string().max(40) }), z.object({ doc: MappingDoc })]);
/** POST /api/review-items/:id/decision */
export const ReviewItemDecisionBody = z.object({
  // @relation(US-205b, scope=range_start)
  /** crm_changed: use_correction (= approve) or keep_crm (= reject) */
  decision: z.enum(["approve", "merge", "reject", "use_correction", "keep_crm"]),
  // @relation(US-205b, scope=range_end)
  /** which candidate (default: the best); remote record id or local contact id */
  candidateId: z.string().min(1).max(64).optional(),
  /** merge: fields where the captured value wins (remote field names for CRM items, contact fields locally) */
  fieldChoices: z.array(z.string().min(1).max(100)).max(50).optional(),
  reason: z.string().trim().max(500).optional(),
});
/** POST /api/sync-errors/:leadId/retry */
export const SyncErrorRetryBody = z.object({ contact: ContactFields.partial().optional() });
/** POST /api/sync-errors/:leadId/fix */
export const SyncErrorFixBody = z.object({
  field: z.string().min(1).max(100),
  value: z.string().min(1).max(255),
  applyToSimilar: z.boolean().default(false),
});
