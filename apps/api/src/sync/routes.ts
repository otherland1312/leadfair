// @relation(REQ-NF-047, REQ-F-039, REQ-F-022, REQ-F-023, US-208, US-209, US-117, US-416, scope=file)
// Offline sync, devices and badge routes. Registered from app.ts with the app's own helpers
// (auth principal, policy gate, body parsing), so every route follows the same rules as the other API routes.
//   GET  /api/sync/token                 PowerSync token + server time (clock offset)
//   POST /api/sync/mutations             write path, batch <= 500, idempotent per mutation (SPEC-05)
//   GET  /api/devices                    devices of the workspace (admin)
//   POST /api/devices/:id/wipe           remote wipe on next connect
//   GET  /api/events/:id/badge-provider  badge provider config of an event (SPEC-13)
//   PUT  /api/events/:id/badge-provider  set it ("no code"); re-queues unresolved scans
//   GET  /api/badge-scans                badge lookups and their state
//   POST /api/badge-scans/:id/resolve    retry one lookup now (no rescan)
// Conversations, note log and team view (docs/sync-contract.md):
//   POST /api/sync/person-lookup         online duplicate hint: conversations of a person at this event
//   GET  /api/sync/team                  the team view of an event, as RLS + policy allow it (the device gets it by sync)
//   GET  /api/sync/consent-texts         published consent / notice texts (the device gets them by sync)
//   GET  /api/sync/capabilities          the caller's actions (console access check)
import { z } from "zod";
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { BadgeProviderConfig, compilePatterns } from "@leadfair/badge";
import { LEAD_MANAGERS, actionsOf, can, teamViewEvents, visibleEvents, type Action } from "@leadfair/policy";
import { MutationEnvelope } from "@leadfair/sync-core";
import { bodyLimit } from "hono/body-limit";
import type { Principal } from "../auth/principal.ts";
import type { App, Ctx, RouteHelpers } from "../http/index.ts";
import { TokenBuckets } from "../http/ratelimit.ts";
import { log } from "../obs/log.ts";
import { photoRefs } from "../photos/routes.ts";
import * as repo from "../repo.ts";
import { applyBatch, checkDevice } from "./apply.ts";
import { waitForSyncFeed } from "./feed-wait.ts";
import { putSecret, SECRET_NAME } from "./secrets.ts";
import { requeueEvent, requeueScan } from "./badge.ts";
import { issueSyncToken, syncTokenConfig } from "./token.ts";
import { perPersonEnabled } from "../privacy/works-council.ts";
import { contactButtons } from "../routing/team-comms.ts";
import { TEAMS_ADDRESS_SQL } from "../teams/address.ts";

export interface SyncRouteHelpers extends RouteHelpers {
  db: Db;
  jobs: JobRunner;
  /** signs the member photo URLs of the team strip */
  hashSecret: string;
  /** the `tenant-secrets` subkey of keys.ts (badge provider credentials) */
  secretsKey: Buffer;
}

/** Enforced on the stream, with or without Content-Length. Card images still travel in mutations. */
export const MAX_BODY_BYTES = 5_000_000;
const DeviceId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export function registerSyncRoutes(app: App, h: SyncRouteHelpers, o: { buckets?: TokenBuckets } = {}) {
  const { db, jobs, need, body, fail, ctxOf, hashSecret } = h;
  // SPEC-05 upload storms: 429 + Retry-After, per login (not per client-chosen device id) and per workspace
  const buckets = o.buckets ?? new TokenBuckets(Date.now, 50_000);
  const perLogin = { capacity: 20, ratePerSec: 5 };
  const perTenant = { capacity: 100, ratePerSec: 25 };
  const throttle = (p: Principal, kind: string) =>
    Math.max(
      buckets.take(`${kind}:${p.tenantId}:${p.ref}`, perLogin).retryAfterMs,
      buckets.take(`${kind}:${p.tenantId}`, perTenant).retryAfterMs,
    );

  async function visibleEventIds(p: Principal): Promise<string[]> {
    return (await db.read(p.tenantId, (q) => repo.listEvents(q, p.tenantId, visibleEvents(p)))).map((e) => e.id);
  }

  app.get("/api/sync/token", async (c) => {
    const p = need(c, "event.read");
    const device = c.req.query("device");
    // @relation(REQ-F-039, scope=range_start)
    // The token is always issued to one registered device of this login
    if (!device || !DeviceId.safeParse(device).success || device === "server")
      fail(400, "device id required (?device=)");
    // @relation(REQ-F-039, scope=range_end)
    const check = await db.command(ctxOf(c, p), async (tx) => {
      const r = (
        await tx.q("select principal, wipe_requested_at, wiped_at from device where tenant_id = $1 and id = $2", [
          p.tenantId,
          device,
        ])
      ).rows[0];
      if (r?.wipe_requested_at) {
        // only the login the device belongs to acknowledges the wipe (no false "wiped" by others)
        if (!r.wiped_at && r.principal === p.ref) {
          await tx.q("update device set wiped_at = now() where tenant_id = $1 and id = $2", [p.tenantId, device]);
          await tx.audit("device.wiped", "device", device!, {});
        }
        return { ok: false as const, status: 410 as const, error: "wiped" };
      }
      return checkDevice(tx, p, device!);
    });
    // @relation(REQ-F-039, scope=range_start)
    // The app empties its local store when it sees 410.
    if (!check.ok) fail(check.status, check.error, check.status === 410 ? { wipe: true } : {});
    // @relation(REQ-F-039, scope=range_end)
    const cfg = syncTokenConfig();
    if (!cfg) fail(503, "sync service not configured (POWERSYNC_JWT_SECRET)");
    const t = await issueSyncToken(cfg!, p, await visibleEventIds(p), device!);
    return c.json({ ...t, serverTime: Date.now() });
  });

  app.post(
    "/api/sync/mutations",
    bodyLimit({
      maxSize: MAX_BODY_BYTES,
      onError: (c) => c.json({ error: "batch too large", maxBytes: MAX_BODY_BYTES }, 413),
    }),
    async (c) => {
      const p = need(c, "lead.capture");
      const wait = throttle(p, "sync");
      if (wait)
        return c.json({ error: "slow down", retryAfterMs: wait }, 429, {
          "retry-after": String(Math.ceil(wait / 1000)),
        });
      const batch = await body(c, MutationEnvelope);
      const traceId = c.get("traceId");
      const res = await db.command(ctxOf(c, p), (tx: Tx) => applyBatch({ jobs }, tx, p, batch, traceId));
      if ("ok" in res) {
        if (res.ok) throw new Error("unreachable");
        return c.json({ error: res.error, ...(res.status === 410 ? { wipe: true } : {}) }, res.status);
      }
      if (res.rejected.length)
        log("info", "sync batch with rejections", {
          device: batch.device_id,
          applied: res.applied.length,
          rejected: res.rejected.map((r) => r.code),
        });
      // The PowerSync write checkpoint the phone asks for next must already contain these rows
      if (res.applied.length) await waitForSyncFeed(db, p.tenantId).catch(() => "none");
      return c.json(res);
    },
  );

  // ---------- person lookup, team view, consent texts, capabilities ----------
  const Key = z.string().regex(/^[0-9a-f]{64}$/);
  // POST with a body, so no key reaches access or proxy logs
  app.post("/api/sync/person-lookup", async (c) => {
    const started = performance.now();
    const p = need(c, "event.read");
    // sync contract 1.3: the fresh capture's name, so the server can say whether the person behind the
    // key has a compatible name (`nameChecked`): the phone may show a colleague's conversation it has not synced yet
    const Name = z.string().trim().max(200).nullable().optional();
    const b = await body(
      c,
      z
        .object({
          event: z.string(),
          keys: z.array(Key).min(1).max(4),
          name: z.object({ first: Name, last: Name }).strict().optional(),
        })
        .strict(),
    );
    const eventId = b.event;
    const keys = b.keys;
    if (!repo.isUuid(eventId)) fail(400, "event id required");
    need(c, "event.read", { eventId });
    // The event team sees every conversation of the person here; capture-only logins (device keys) their own
    const team = can(p, "team.read", { eventId }).allow;
    if (!team && !can(p, "lead.capture", { eventId }).allow) fail(403, "forbidden", { action: "team.read" });
    const wait = throttle(p, "lookup");
    if (wait)
      return c.json({ error: "slow down", retryAfterMs: wait }, 429, { "retry-after": String(Math.ceil(wait / 1000)) });
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select l.id, l.owner_user_id, l.owner_label, l.captured_at, l.intention, l.captured_by_principal, l.person_id,
                case when $5::boolean and (coalesce($6, '') <> '' or coalesce($7, '') <> '') and (coalesce(pe.first_name, '') <> '' or coalesce(pe.last_name, '') <> '')
                     then _lc_names_compatible($6, $7, pe.first_name, pe.last_name) else null end as name_checked
         from person_key pk join lead l on l.tenant_id = pk.tenant_id and l.person_id = pk.person_id
         left join person pe on pe.tenant_id = l.tenant_id and pe.id = l.person_id
         where pk.tenant_id = $1 and pk.key = any($2::text[]) and l.event_id = $3 and l.deleted_at is null and l.erased_at is null
           and l.status <> 'discarded' and ($4::text is null or l.captured_by_principal = $4)
         order by l.captured_at desc, l.id limit 20`,
          [p.tenantId, keys, eventId, team ? null : p.ref, !!b.name, b.name?.first ?? null, b.name?.last ?? null],
        ),
      )
    ).rows;
    const seen = new Set<string>();
    const conversations = rows
      .filter((r) => !seen.has(r.id) && seen.add(r.id))
      .map((r) => ({
        id: r.id,
        ownerUserId: r.owner_user_id,
        ownerLabel: r.owner_label,
        capturedAt: new Date(r.captured_at).toISOString(),
        intention: r.intention,
        mine: r.captured_by_principal === p.ref,
        ...(r.name_checked === null || r.name_checked === undefined ? {} : { nameChecked: r.name_checked === true }),
      }));
    return c.json({
      personId: rows[0]?.person_id ?? null,
      conversations,
      tookMs: Math.round(performance.now() - started),
    });
  });

  app.get("/api/sync/team", async (c) => {
    const p = need(c, "team.read");
    const eventId = c.req.query("event") ?? "";
    if (!repo.isUuid(eventId)) fail(400, "event id required (?event=)");
    need(c, "team.read", { eventId });
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select l.id, l.tenant_id, l.event_id, l.person_id,
                nullif(btrim(coalesce(l.contact ->> 'firstName', '') || ' ' || coalesce(l.contact ->> 'lastName', '')), '') as person_name,
                l.contact ->> 'company' as company, l.owner_user_id, l.owner_label, l.intention, l.captured_at, l.updated_at,
                l.handed_by_user_id, l.handed_by_label, l.handed_at, l.handover_note_id
         from lead l where l.tenant_id = $1 and l.event_id = $2 and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'
         order by l.captured_at desc limit 5000`,
        [p.tenantId, eventId],
      ),
    );
    const notes = await db.read(p.tenantId, (q) =>
      q.query(
        `select n.id, n.tenant_id, n.lead_id, l.event_id, n.author_user_id, n.author_label, n.body, n.created_at, n.hlc, n.edited_at, n.updated_at, to_jsonb(n.mentions) as mentions
         from note_entry n join lead l on l.tenant_id = n.tenant_id and l.id = n.lead_id
         where n.tenant_id = $1 and l.event_id = $2 and n.deleted_at is null and n.visibility = 'team' and l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'
         order by n.lead_id, n.hlc limit 20000`,
        [p.tenantId, eventId],
      ),
    );
    // @relation(US-247, scope=range_start)
    // The event team's help requests (what the team_help bucket carries)
    const help = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, tenant_id, event_id, lead_id, requester_user_id, requester_label, topic, to_jsonb(targets) as targets, created_at, expires_at, answered_by_user_id, answered_by_label, answered_at from help_request where tenant_id = $1 and event_id = $2 order by created_at desc limit 500",
        [p.tenantId, eventId],
      ),
    );
    // @relation(US-247, scope=range_end)
    return c.json({ conversations: r.rows, notes: notes.rows, help: help.rows });
  });

  // @relation(US-216-AC5, US-356, scope=range_start)
  // The Team tab's member strip. The event team = members whose role works at
  // the booth (booth staff, expert, event manager) and whose scopes include this event (null = every event): id,
  // display name, the login label the team view already carries as owner_label (so the phone can match), role.
  // Not a sync table (contract unchanged): the phone caches the answer. `perPerson` = the workspace's works-council
  // switch: only then may the phone show per-person counts.
  app.get("/api/sync/team-members", async (c) => {
    const p = need(c, "team.read");
    const eventId = c.req.query("event") ?? "";
    if (!repo.isUuid(eventId)) fail(400, "event id required (?event=)");
    need(c, "team.read", { eventId });
    const out = await db.read(p.tenantId, async (q) => {
      const r = await q.query(
        `select m.user_id, u.display_name, u.email, m.role, m.phone, ${TEAMS_ADDRESS_SQL} as teams_address from membership m join app_user u on u.id = m.user_id
         where m.tenant_id = $1 and m.role in ('booth_staff', 'expert', 'event_manager') and (m.event_scopes is null or $2::uuid = any(m.event_scopes))
           and m.pending_since is null and (m.access_until is null or m.access_until > now())
         order by coalesce(u.display_name, u.email) limit 200`,
        [p.tenantId, eventId],
      );
      // @relation(US-248, US-125, scope=range_start)
      // The member's own phone number (only what they set themselves) and the workspace's contact buttons
      // each member's photo (signed short-lived URL + sha for the phone's offline cache) or null
      const photos = await photoRefs(
        q,
        hashSecret,
        p.tenantId,
        r.rows.map((m) => m.user_id),
      );
      // @relation(US-248, US-125, scope=range_end)
      return {
        // @relation(US-248-AC5, scope=range_start)
        // The Teams address for the Teams chat / call links (null = no Teams button)
        members: r.rows.map((m) => ({
          userId: m.user_id,
          displayName: m.display_name ?? null,
          label: m.email,
          role: m.role,
          phone: m.phone ?? null,
          teamsAddress: m.teams_address ?? null,
          photo: photos.get(m.user_id) ?? null,
        })),
        // @relation(US-248-AC5, scope=range_end)
        perPerson: await perPersonEnabled(q, p.tenantId),
        contactButtons: await contactButtons(q, p.tenantId),
      };
    });
    return c.json(out);
  });
  // @relation(US-216-AC5, US-356, scope=range_end)

  app.get("/api/sync/consent-texts", async (c) => {
    const p = need(c, "consent_text.read");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, tenant_id, purpose, language, version, body, valid_from from consent_notice where tenant_id = $1 order by purpose, language, valid_from",
        [p.tenantId],
      ),
    );
    return c.json(r.rows);
  });

  app.get("/api/sync/capabilities", async (c) => {
    const p = need(c, "tenant.read");
    return c.json({ role: p.role, actions: actionsOf(p), teamEvents: teamViewEvents(p, await visibleEventIds(p)) });
  });

  // @relation(REQ-F-039, scope=range_start)
  // ---------- devices ----------
  app.get("/api/devices", async (c) => {
    const p = need(c, "member.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select id, principal, app_version, first_seen, last_seen, wipe_requested_at, wiped_at from device where tenant_id = $1 order by last_seen desc",
        [p.tenantId],
      ),
    );
    return c.json(
      r.rows.map((d) => ({
        id: d.id,
        principal: d.principal,
        appVersion: d.app_version,
        firstSeen: d.first_seen,
        lastSeen: d.last_seen,
        wipeRequestedAt: d.wipe_requested_at,
        wipedAt: d.wiped_at,
      })),
    );
  });
  // @relation(REQ-F-039, scope=range_end)

  app.post("/api/devices/:id/wipe", async (c) => {
    const p = need(c, "lead.capture");
    const id = c.req.param("id");
    if (!DeviceId.safeParse(id).success) fail(404, "not found");
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const d = (
        await tx.q("select principal from device where tenant_id = $1 and id = $2 for update", [p.tenantId, id])
      ).rows[0];
      if (!d) return "missing" as const;
      // admins wipe any device; everyone else only their own
      if (d.principal !== p.ref && !can(p, "member.manage").allow) return "forbidden" as const;
      await tx.q(
        "update device set wipe_requested_at = coalesce(wipe_requested_at, now()), wipe_requested_by = $3 where tenant_id = $1 and id = $2",
        [p.tenantId, id, p.ref],
      );
      // revoke the credential too: a device key of a lost phone must stop working on every route
      let revoked: string | null = null;
      if (typeof d.principal === "string" && d.principal.startsWith("apikey:")) {
        const keyId = d.principal.slice(7);
        const r = await tx.q(
          "update api_key set revoked_at = coalesce(revoked_at, now()) where tenant_id = $1 and id = $2 returning id",
          [p.tenantId, keyId],
        );
        if (r.rowCount) revoked = keyId;
      }
      await tx.audit("device.wipe_requested", "device", id, { revokedApiKey: revoked });
      return "ok" as const;
    });
    if (out === "missing") fail(404, "not found");
    if (out === "forbidden") fail(403, "only admins can wipe another login's device");
    return c.json({ id, wipeRequested: true });
  });

  // ---------- tenant secrets: write-only, encrypted, bound to one host ----------
  app.get("/api/secrets", async (c) => {
    const p = need(c, "integration.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select name, allowed_host, updated_by, updated_at from tenant_secret where tenant_id = $1 order by name",
        [p.tenantId],
      ),
    );
    return c.json(
      r.rows.map((x) => ({
        name: x.name,
        allowedHost: x.allowed_host,
        updatedBy: x.updated_by,
        updatedAt: x.updated_at,
      })),
    );
  });

  app.put("/api/secrets/:name", async (c) => {
    const p = need(c, "integration.manage");
    const name = c.req.param("name");
    if (!SECRET_NAME.test(name)) fail(400, "secret name: a-z, 0-9, _ and -");
    const b = await body(
      c,
      z.object({ value: z.string().min(1).max(4096), allowedHost: z.string().regex(/^[A-Za-z0-9.-]{1,253}$/) }),
    );
    await db.command(ctxOf(c, p), async (tx) => {
      await putSecret(h.secretsKey, tx, name, b.value, b.allowedHost, p.ref);
      await tx.audit("secret.stored", "tenant_secret", name, { allowedHost: b.allowedHost.toLowerCase() });
    });
    return c.json({ name, allowedHost: b.allowedHost.toLowerCase() });
  });

  app.delete("/api/secrets/:name", async (c) => {
    const p = need(c, "integration.manage");
    const name = c.req.param("name");
    if (!SECRET_NAME.test(name)) fail(404, "not found");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const r = await tx.q("delete from tenant_secret where tenant_id = $1 and name = $2", [p.tenantId, name]);
      if (r.rowCount) await tx.audit("secret.deleted", "tenant_secret", name, {});
      return r.rowCount ?? 0;
    });
    if (!n) fail(404, "not found");
    return c.json({ name, deleted: true });
  });

  // ---------- badge providers (SPEC-13) ----------
  async function eventInScope(c: Ctx, action: Action) {
    const p = need(c, action);
    const id = c.req.param("id")!;
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev) fail(404, "not found");
    need(c, action, { eventId: ev!.id });
    return { p, ev: ev! };
  }

  app.get("/api/events/:id/badge-provider", async (c) => {
    const { p, ev } = await eventInScope(c, "integration.manage");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        "select config, updated_at, updated_by from badge_provider_config where tenant_id = $1 and event_id = $2",
        [p.tenantId, ev.id],
      ),
    );
    if (!r.rows[0]) return c.json({ eventId: ev.id, config: null });
    return c.json({
      eventId: ev.id,
      config: r.rows[0].config,
      updatedAt: r.rows[0].updated_at,
      updatedBy: r.rows[0].updated_by,
    });
  });

  app.put("/api/events/:id/badge-provider", async (c) => {
    // badge providers send credentials to third parties: admin + MFA only
    const { p, ev } = await eventInScope(c, "integration.manage");
    const cfg = await body(c, BadgeProviderConfig);
    try {
      compilePatterns(cfg.patterns);
    } catch (e) {
      fail(400, "invalid badge pattern", { reason: (e as Error).message });
    }
    const requeued = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        `insert into badge_provider_config (tenant_id, event_id, config, updated_by) values ($1, $2, $3, $4)
         on conflict (tenant_id, event_id) do update set config = excluded.config, updated_by = excluded.updated_by, updated_at = now()`,
        [p.tenantId, ev.id, cfg, p.ref],
      );
      await tx.audit("badge_provider.configured", "event", ev.id, {
        provider: cfg.provider.provider,
        patterns: cfg.patterns.length,
      });
      return requeueEvent(jobs, tx, ev.id);
    });
    return c.json({ eventId: ev.id, config: cfg, requeued });
  });

  app.get("/api/badge-scans", async (c) => {
    const p = need(c, "lead.read");
    const eventId = c.req.query("event");
    if (eventId && !repo.isUuid(eventId)) fail(400, "bad event id");
    const r = await db.read(p.tenantId, (q) =>
      q.query(
        `select s.id, s.lead_id, s.event_id, s.status, s.attempts, s.last_error, s.provider, s.created_at, s.resolved_at from badge_scan s
         join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id
         where s.tenant_id = $1 and ($2::uuid[] is null or s.event_id = any($2)) and ($3::uuid is null or s.event_id = $3)
           and ($4::text is null or l.captured_by_principal = $4)
         order by s.created_at desc limit 1000`,
        // booth staff and device keys see the scans of their own leads only
        [p.tenantId, visibleEvents(p), eventId ?? null, LEAD_MANAGERS.has(p.role) ? null : p.ref],
      ),
    );
    return c.json(
      r.rows.map((s) => ({
        id: s.id,
        leadId: s.lead_id,
        eventId: s.event_id,
        status: s.status,
        attempts: s.attempts,
        lastError: s.last_error,
        provider: s.provider,
        createdAt: s.created_at,
        resolvedAt: s.resolved_at,
      })),
    );
  });

  app.post("/api/badge-scans/:id/resolve", async (c) => {
    const p = need(c, "lead.capture");
    const id = c.req.param("id");
    if (!repo.isUuid(id)) fail(404, "not found");
    const wait = throttle(p, "badge-retry");
    if (wait)
      return c.json({ error: "slow down", retryAfterMs: wait }, 429, { "retry-after": String(Math.ceil(wait / 1000)) });
    const scan = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select s.id, s.event_id, s.status, l.captured_by_principal from badge_scan s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id where s.tenant_id = $1 and s.id = $2",
          [p.tenantId, id],
        ),
      )
    ).rows[0];
    if (!scan || (!LEAD_MANAGERS.has(p.role) && scan.captured_by_principal !== p.ref)) fail(404, "not found");
    need(c, "lead.capture", { eventId: scan.event_id });
    if (scan.status === "resolved") return c.json({ id, status: "resolved" });
    await db.command(ctxOf(c, p), async (tx) => {
      await requeueScan(jobs, tx, id);
      await tx.audit("badge.retry_requested", "badge_scan", id, {});
    });
    return c.json({ id, status: "pending" });
  });
}
