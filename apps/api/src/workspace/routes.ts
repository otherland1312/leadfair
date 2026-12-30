// @relation(REQ-F-001, scope=file)
// Identity and workspace API (SPEC-20): the signed-in identity, self-serve workspace
// sign-up, members, API keys, events and questionnaires, the capture app's boot config, and the
// tenant's hash-chained audit log (SPEC-16).
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { fromDb, verifyTenantChain, type Db } from "@leadfair/db";
import { Questionnaire } from "@leadfair/domain";
import { API_KEY_SCOPES, MEMBER_ROLES, inEventScope, visibleEvents, type Action } from "@leadfair/policy";
import { newApiKey } from "../auth/apikeys.ts";
import type { Principal } from "../auth/principal.ts";
import { DEV_ISSUER } from "../auth/providers.ts";
import { workspaceBrand } from "../branding/routes.ts";
import type { App, Ctx, RouteHelpers } from "../http/index.ts";
import { log } from "../obs/log.ts";
import { photoRefs } from "../photos/routes.ts";
import * as repo from "../repo.ts";
import { disableSubscriptionsOf } from "../v1/webhooks.ts";

export interface WorkspaceRouteDeps {
  db: Db;
  hashSecret: string;
  /** issuer of members added by e-mail */
  memberIssuer?: string;
  /** reported to the capture app in GET /api/config */
  mode: Record<string, string>;
  /** rate limit of the audit chain verification; throws 429 */
  verifyLimit: (c: Ctx, p: Principal) => void;
}

export function registerWorkspaceRoutes(app: App, d: WorkspaceRouteDeps, h: RouteHelpers) {
  const { db, hashSecret } = d;
  const { need, body, ctxOf, fail } = h;

  // @relation(REQ-F-001, scope=range_start)
  // ---------- identity + workspace (SPEC-20) ----------
  app.get("/api/me", async (c) => {
    const id = c.get("identity");
    const p = c.get("principal");
    if (!id && !p) fail(401, "authentication required");
    // the tenant picker shows workspace names. Each name is read under that tenant's own RLS
    // context, and only for memberships the verified identity already holds (capped).
    const ms = (c.get("memberships") ?? []).slice(0, 50);
    const names = new Map<string, string>();
    // the workspace logo for the console shell and the sign-in steps after the workspace is known
    const brands = new Map<string, Awaited<ReturnType<typeof workspaceBrand>>>();
    for (const m of ms) {
      const r = await db.read(m.tenantId, async (q) => ({
        t: await q.query("select name from tenant where id = $1", [m.tenantId]),
        brand: await workspaceBrand(q, m.tenantId),
      }));
      if (r.t.rows[0]) names.set(m.tenantId, String(r.t.rows[0].name));
      brands.set(m.tenantId, r.brand);
    }
    return c.json({
      identity: id ? { issuer: id.issuer, subject: id.subject, email: id.email, mfa: id.mfa } : null,
      memberships: ms.map((m) => ({
        tenantId: m.tenantId,
        tenantName: names.get(m.tenantId) ?? null,
        role: m.role,
        eventScopes: m.eventScopes,
        brand: brands.get(m.tenantId) ?? null,
      })),
      principal: p
        ? { kind: p.kind, tenantId: p.tenantId, role: p.role, eventScopes: p.eventScopes, mfa: p.mfa, scopes: p.scopes }
        : null,
    });
  });
  // @relation(REQ-F-001, scope=range_end)

  // Self-serve sign-up: a verified identity creates an EU workspace and becomes its owner.
  app.post("/api/tenants", async (c) => {
    const id = c.get("identity");
    if (!id) fail(401, "sign in first");
    const b = await body(c, TenantCreateBody);
    const tenantId = randomUUID();
    const out = await db.command(
      { tenantId, actor: { type: "system", id: "signup" }, requestId: c.get("requestId") },
      async (tx) => {
        const userId = (
          await tx.q("select ensure_user($1, $2, $3) as id", [id!.issuer, id!.subject, id!.email ?? null])
        ).rows[0].id as string;
        await tx.q("insert into tenant (id, name, residency) values ($1, $2, 'eu')", [tenantId, b.name]);
        await tx.q("insert into membership (tenant_id, user_id, role) values ($1, $2, 'owner')", [tenantId, userId]);
        await tx.audit("tenant.created", "tenant", tenantId, { residency: "eu", ownerUserId: userId });
        await tx.audit("member.upserted", "membership", userId, { role: "owner", eventScopes: null });
        await tx.outbox("tenant.created", tenantId, { tenantId });
        return { userId };
      },
    );
    log("info", "tenant created", { tenantId });
    return c.json({ tenant: { id: tenantId, name: b.name, residency: "eu" }, role: "owner", userId: out.userId }, 201);
  });

  app.get("/api/tenant", async (c) => {
    const p = need(c, "tenant.read");
    return c.json(await db.read(p.tenantId, (q) => repo.getTenant(q, p.tenantId)));
  });

  app.get("/api/members", async (c) => {
    const p = need(c, "member.read");
    const { rows, photos } = await db.read(p.tenantId, async (q) => {
      const r = await q.query(
        "select m.user_id, u.email, u.display_name, u.issuer, m.role, m.event_scopes from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 order by u.email",
        [p.tenantId],
      );
      return {
        rows: r,
        photos: await photoRefs(
          q,
          hashSecret,
          p.tenantId,
          r.rows.map((x) => x.user_id),
        ),
      };
    });
    // the member's display name for pickers and labels; null = not set
    // the member's photo (signed URL, members of this workspace only) or null (initials)
    return c.json(
      rows.rows.map((r) => ({
        userId: r.user_id,
        email: r.email,
        displayName: r.display_name ?? null,
        issuer: r.issuer,
        role: r.role,
        eventScopes: r.event_scopes,
        photo: photos.get(r.user_id) ?? null,
      })),
    );
  });

  app.post("/api/members", async (c) => {
    const p = need(c, "member.manage");
    const b = await body(
      c,
      z.object({
        email: z.email(),
        subject: z.string().min(1).optional(),
        issuer: z.string().min(1).optional(),
        role: z.enum(MEMBER_ROLES),
        eventScopes: z.array(z.uuid()).nullable().optional(),
      }),
    );
    if (b.role === "owner") need(c, "member.manage_owner");
    const issuer = b.issuer ?? d.memberIssuer ?? DEV_ISSUER;
    const subject = b.subject ?? b.email.toLowerCase();
    const res = await db.command(ctxOf(c, p), async (tx) => {
      if (b.eventScopes?.length) {
        const n = (
          await tx.q("select count(*)::int as n from event where tenant_id = $1 and id = any($2)", [
            p.tenantId,
            b.eventScopes,
          ])
        ).rows[0].n;
        if (n !== b.eventScopes.length) fail(400, "unknown event in eventScopes");
      }
      const userId = (await tx.q("select ensure_user($1, $2, $3) as id", [issuer, subject, b.email.toLowerCase()]))
        .rows[0].id as string;
      const prev = (
        await tx.q("select role from membership where tenant_id = $1 and user_id = $2", [p.tenantId, userId])
      ).rows[0];
      if (prev?.role === "owner" && b.role !== "owner") need(c, "member.manage_owner");
      await tx.q(
        `insert into membership (tenant_id, user_id, role, event_scopes) values ($1, $2, $3, $4)
         on conflict (tenant_id, user_id) do update set role = excluded.role, event_scopes = excluded.event_scopes, updated_at = now()`,
        [p.tenantId, userId, b.role, b.eventScopes ?? null],
      );
      await tx.audit("member.upserted", "membership", userId, {
        role: b.role,
        previousRole: prev?.role ?? null,
        eventScopes: b.eventScopes ?? null,
      });
      return { userId };
    });
    return c.json({ userId: res.userId, role: b.role, eventScopes: b.eventScopes ?? null }, 201);
  });

  // ---------- API keys (SPEC-20) ----------
  app.get("/api/api-keys", async (c) => {
    const p = need(c, "apikey.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, name, scopes, event_scopes, created_by, created_at, expires_at, revoked_at, last_used_at from api_key where tenant_id = $1 order by created_at desc",
        [p.tenantId],
      ),
    );
    return c.json(
      r.rows.map((k) => ({
        id: k.id,
        name: k.name,
        scopes: k.scopes,
        eventScopes: k.event_scopes,
        createdBy: k.created_by,
        createdAt: k.created_at,
        expiresAt: k.expires_at,
        revokedAt: k.revoked_at,
        lastUsedAt: k.last_used_at,
      })),
    );
  });

  app.post("/api/api-keys", async (c) => {
    const p = need(c, "apikey.manage");
    const b = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(100),
        scopes: z.array(z.enum(API_KEY_SCOPES as unknown as [Action, ...Action[]])).min(1),
        eventScopes: z.array(z.uuid()).nullable().optional(),
        expiresInDays: z.number().int().min(1).max(365).default(90),
      }),
    );
    const k = newApiKey();
    const expiresAt = new Date(Date.now() + b.expiresInDays * 86_400_000).toISOString();
    await db.command(ctxOf(c, p), async (tx) => {
      if (b.eventScopes?.length) {
        const n = (
          await tx.q("select count(*)::int as n from event where tenant_id = $1 and id = any($2)", [
            p.tenantId,
            b.eventScopes,
          ])
        ).rows[0].n;
        if (n !== b.eventScopes.length) fail(400, "unknown event in eventScopes");
      }
      await tx.q(
        "insert into api_key (tenant_id, id, name, secret_hash, scopes, event_scopes, created_by, expires_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
        [p.tenantId, k.id, b.name, k.secretHash, b.scopes, b.eventScopes ?? null, p.ref, expiresAt],
      );
      await tx.audit("apikey.created", "api_key", k.id, {
        name: b.name,
        scopes: b.scopes,
        eventScopes: b.eventScopes ?? null,
        expiresAt,
      });
    });
    return c.json(
      { id: k.id, key: k.key, scopes: b.scopes, expiresAt, note: "the key is shown once; store it now" },
      201,
    );
  });

  app.delete("/api/api-keys/:id", async (c) => {
    const p = need(c, "apikey.manage");
    const id = c.req.param("id");
    if (!repo.isUuid(id)) fail(404, "not found");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q(
        "update api_key set revoked_at = now() where tenant_id = $1 and id = $2 and revoked_at is null",
        [p.tenantId, id],
      );
      if (r.rowCount) {
        await tx.audit("apikey.revoked", "api_key", id, {});
        // the key's webhook subscriptions stop with it (audited, open deliveries dead-lettered)
        await disableSubscriptionsOf(tx, `apikey:${id}`, "the API key that created it was revoked");
      }
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ id, revoked: true });
  });

  // ---------- events + questionnaires ----------
  app.get("/api/events", async (c) => {
    const p = need(c, "event.read");
    const evs = await db.read(p.tenantId, (q) => repo.listEvents(q, p.tenantId, visibleEvents(p)));
    return c.json(
      evs.map((e) => ({
        id: e.id,
        slug: e.slug,
        name: e.name,
        startsOn: e.startsOn,
        endsOn: e.endsOn,
        questionnaireVersionId: e.questionnaireVersionId,
        rating: e.rating,
      })),
    );
  });

  app.post("/api/events", async (c) => {
    const p = need(c, "event.create");
    const b = await body(
      c,
      z.object({
        slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
        name: z.string().trim().min(1).max(200),
        startsOn: z.iso.date().optional(),
        endsOn: z.iso.date().optional(),
        questionnaire: Questionnaire,
      }),
    );
    const ev = await db
      .command(ctxOf(c, p), (tx) => repo.createEvent(tx, b))
      .catch((e) =>
        String(e.message).includes("event_tenant_id_slug_key") ? fail(409, "slug already used") : Promise.reject(e),
      );
    return c.json(ev, 201);
  });

  app.get("/api/events/:id", async (c) => {
    const p = need(c, "event.read");
    const id = c.req.param("id");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev || !inEventScope(p, ev.id)) fail(404, "not found");
    return c.json(ev);
  });

  // Capture app boot: the event config to capture against (first visible event by default).
  app.get("/api/config", async (c) => {
    const p = need(c, "event.read");
    const wanted = c.req.query("event");
    const evs = await db.read(p.tenantId, (q) => repo.listEvents(q, p.tenantId, visibleEvents(p)));
    const ev = wanted ? evs.find((e) => e.id === wanted || e.slug === wanted) : evs[0];
    if (!ev) fail(404, "no event available for this login");
    return c.json({
      event: repo.eventConfig(ev!),
      events: evs.map((e) => ({ id: e.id, name: e.name })),
      mode: d.mode,
      capturedBy: p.label,
    });
  });

  // ---------- audit (SPEC-16) ----------
  app.get("/api/audit", async (c) => {
    const p = need(c, "audit.read");
    const entity = c.req.query("entity");
    const entityId = c.req.query("entityId");
    const limit = Math.min(1000, Math.max(1, Number(c.req.query("limit") ?? 200) || 200));
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select * from audit_log where tenant_id = $1 and ($2::text is null or entity = $2) and ($3::text is null or entity_id = $3) order by seq desc limit $4",
        [p.tenantId, entity ?? null, entityId ?? null, limit],
      ),
    );
    return c.json(r.rows.map(fromDb));
  });

  app.get("/api/audit/verify", async (c) => {
    const p = need(c, "audit.read");
    d.verifyLimit(c, p);
    return c.json(
      await db.read(p.tenantId, async (q) => {
        await q.query("select set_config('statement_timeout', '30s', true)"); // a long chain may take longer than the role's 5 s
        return verifyTenantChain(q, p.tenantId);
      }),
    );
  });
}

/** POST /api/tenants; also validates and documents the /v1 workspace endpoint. The raw length is checked
 * before trimming, as the published schema (maxLength 200) says. */
export const TenantCreateBody = z.object({ name: z.string().max(200).trim().min(1).max(200) });
