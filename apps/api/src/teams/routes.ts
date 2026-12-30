// @relation(US-261, scope=file)
// Console routes for Teams channels. Permission teams.manage (owner, admin, event manager; event-scoped):
// a channel for the whole workspace needs a workspace-wide role (owner / admin), a channel for one event the event in
// the caller's scope. The flow URL is a bearer secret: sealed on write (keyring purpose teams.webhook), never returned
// (only its last 6 characters), never logged or audited.
//   GET    /api/teams/channels                 the caller's channels + count of broken ones (console banner)
//   POST   /api/teams/channels                 {name, eventId|null, url, cardTypes, language, mentions?, digestTime?}
//   PATCH  /api/teams/channels/:id             {name?, cardTypes?, language?, mentions?, digestTime?, version}
//   PUT    /api/teams/channels/:id/url         {url}   rotate (the old URL is gone)
//   DELETE /api/teams/channels/:id             with its queued cards
//   POST   /api/teams/channels/:id/test        send a test card now: {ok, status, reason, mention}; success sets "working";
//                                               after a failed test the next waits testCooldownMs; a pending 429
//                                               (retry_after_until) answers rate_limited without a POST
//   POST   /api/teams/channels/:id/confirm     {visible: true, mentionWorks?} the admin sees the test card in Teams
//                                               ("Confirmed visible"); mentionWorks false = plain names
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Db, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { can, visibleEvents } from "@leadfair/policy";
import type { EgressFetch } from "@leadfair/egress";
import { checkWorkflowsUrl, urlTail, WorkflowsUrlRefused, type WorkflowsPolicy } from "@leadfair/egress/workflows";
import type { Principal } from "../auth/principal.ts";
import type { Keyring } from "../crm/secrets.ts";
import type { RouteHelpers } from "../crm/routes.ts";
import { isUuid } from "../repo.ts";
import type { Clock } from "../webhooks/deliver.ts";
import { consoleLink, renderCard } from "./cards.ts";
import { CARD_TYPES, TeamsService, type TeamsPolicy } from "./delivery.ts";
import type { App, Ctx } from "../http/index.ts";

export interface TeamsRouteOptions {
  egress?: WorkflowsPolicy & { timeoutMs?: number };
  fetch?: EgressFetch;
  clock?: Clock;
  policy?: Partial<TeamsPolicy>;
}

const CardTypes = z.array(z.enum(CARD_TYPES)).min(1).max(CARD_TYPES.length);
const Time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "HH:MM");
/** the account that owns the flow (free text, e.g. "sales-booth@kessler.example"); empty = unknown */
const FlowOwner = z
  .string()
  .trim()
  .max(200)
  .transform((v) => v.replace(/[\u0000-\u001f\u007f]/g, " ") || null)
  .nullable();
export const TeamsChannelBody = z
  .object({
    name: z.string().max(80).trim().min(1),
    eventId: z.string().uuid().nullable(),
    url: z.string().max(2048).trim().min(1),
    cardTypes: CardTypes,
    language: z.enum(["de", "en"]),
    mentions: z.boolean().optional(),
    digestTime: Time.optional(),
    hideCapturedBy: z.boolean().optional(),
    flowOwner: FlowOwner.optional(),
  })
  .strict();
export const TeamsChannelPatch = z
  .object({
    name: z.string().max(80).trim().min(1).optional(),
    cardTypes: CardTypes.optional(),
    language: z.enum(["de", "en"]).optional(),
    mentions: z.boolean().optional(),
    digestTime: Time.optional(),
    hideCapturedBy: z.boolean().optional(),
    flowOwner: FlowOwner.optional(),
    version: z.number().int().positive().optional(),
  })
  .strict();
export const TeamsUrlBody = z.object({ url: z.string().max(2048).trim().min(1) }).strict();
export const TeamsConfirmBody = z.object({ visible: z.literal(true), mentionWorks: z.boolean().optional() }).strict();

const out = (r: any) => ({
  id: r.id,
  name: r.name,
  eventId: r.event_id,
  urlTail: r.url_tail,
  cardTypes: r.card_types,
  language: r.language,
  mentions: r.mentions,
  digestTime: String(r.digest_time).slice(0, 5),
  status: r.status,
  brokenCode: r.broken_code ?? null,
  brokenAt: r.broken_at ?? null,
  lastSuccessAt: r.last_success_at ?? null,
  lastFailureAt: r.last_failure_at ?? null,
  lastError: r.last_error ?? null,
  consecutiveFailures: r.consecutive_failures,
  queued: Number(r.queued ?? 0),
  hideCapturedBy: r.hide_captured_by,
  flowOwner: r.flow_owner ?? null,
  flowOwnerLeft: !!r.flow_owner_left,
  /** the flow owner is a member (a person's account): the console suggests a co-owner */
  flowOwnerIsMember: !!r.flow_owner_user_id,
  confirmedAt: r.confirmed_at ?? null,
  dropped: Number(r.dropped ?? 0),
  retryAfterUntil: r.retry_after_until ?? null,
  createdAt: r.created_at,
  version: r.version,
});
// flow_owner_left: the flow owner was a member when entered and has no active membership any more
const SELECT = `select c.*, (select count(*) from teams_post p where p.tenant_id = c.tenant_id and p.channel_id = c.id and p.status in ('pending', 'retrying', 'sending'))::int as queued,
  (c.flow_owner_user_id is not null and not exists (select 1 from membership m where m.tenant_id = c.tenant_id and m.user_id = c.flow_owner_user_id and m.pending_since is null and (m.access_until is null or m.access_until > now()))) as flow_owner_left
  from teams_channel c`;
/** the member a flow-owner text names (its first e-mail-like token = an active member's sign-in e-mail), or null */
const ownerUserSql = `select m.user_id from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and lower(u.email) = lower($2) and m.pending_since is null limit 1`;
const emailIn = (v: string | null | undefined) =>
  v ? (/[^\s<>()"',;:]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(v)?.[0] ?? null) : null;

export function registerTeamsRoutes(
  app: App,
  d: { db: Db; jobs: JobRunner; keyring: Keyring; consoleUrl?: string } & TeamsRouteOptions,
  h: RouteHelpers,
) {
  const { db } = d;
  const { need, body, fail, ctxOf } = h;
  const svc = new TeamsService({
    db,
    jobs: d.jobs,
    keyring: d.keyring,
    ...(d.consoleUrl ? { consoleUrl: d.consoleUrl } : {}),
    ...(d.egress ? { egress: d.egress } : {}),
    ...(d.fetch ? { fetch: d.fetch } : {}),
    ...(d.clock ? { clock: d.clock } : {}),
    ...(d.policy ? { policy: d.policy } : {}),
  });

  const ownerUser = async (tx: Tx, owner: string | null | undefined) => {
    const e = emailIn(owner);
    return e ? ((await tx.q(ownerUserSql, [tx.ctx.tenantId, e])).rows[0]?.user_id ?? null) : null;
  };

  /** may the caller manage a channel of this scope (null = workspace)? */
  const mayManage = (p: Principal, eventId: string | null) =>
    eventId === null
      ? visibleEvents(p) === null && can(p, "teams.manage").allow
      : can(p, "teams.manage", { eventId }).allow;

  const validUrl = (raw: string) => {
    try {
      checkWorkflowsUrl(raw, svc.urlPolicy);
    } catch (e) {
      fail(422, "url_refused", { reason: e instanceof WorkflowsUrlRefused ? e.reason : "not_a_url" });
    }
  };

  /** the channel if the caller may manage it, else 404 (no existence oracle) */
  const channelFor = async (c: Ctx) => {
    const p = need(c, "teams.manage");
    const id = c.req.param("id")!;
    if (!isUuid(id)) fail(404, "not found");
    const r = (
      await db.read(p.tenantId, (q) => q.query(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, id]))
    ).rows[0];
    if (!r || !mayManage(p, r.event_id)) fail(404, "not found");
    return { p, r };
  };

  app.get("/api/teams/channels", async (c) => {
    const p = need(c, "teams.manage");
    const vis = visibleEvents(p);
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `${SELECT} where c.tenant_id = $1 and ($2::uuid[] is null or c.event_id = any($2::uuid[])) order by c.created_at`,
          [p.tenantId, vis],
        ),
      )
    ).rows;
    const channels = rows.map(out);
    return c.json({ channels, broken: channels.filter((x) => x.status === "broken").length });
  });

  app.post("/api/teams/channels", async (c) => {
    const b = await body(c, TeamsChannelBody);
    const p = need(c, "teams.manage", b.eventId ? { eventId: b.eventId } : {});
    if (!mayManage(p, b.eventId))
      fail(403, b.eventId ? "event outside your scope" : "a workspace channel needs an owner or admin");
    validUrl(b.url);
    const row = await db.command(ctxOf(c, p), async (tx) => {
      if (
        b.eventId &&
        !(
          await tx.q("select 1 from event where tenant_id = $1 and id = $2 and deleted_at is null", [
            p.tenantId,
            b.eventId,
          ])
        ).rowCount
      )
        fail(404, "event not found");
      const id = (await tx.q("select gen_random_uuid() as id")).rows[0].id as string;
      const sealed = await svc.sealUrl(tx, id, b.url);
      await tx.q(
        "insert into teams_channel (tenant_id, id, event_id, name, url_sealed, url_tail, card_types, language, mentions, digest_time, created_by, hide_captured_by, flow_owner, flow_owner_user_id) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)",
        [
          p.tenantId,
          id,
          b.eventId,
          b.name,
          sealed,
          urlTail(b.url),
          [...new Set(b.cardTypes)],
          b.language,
          b.mentions ?? true,
          b.digestTime ?? "18:00",
          p.ref,
          b.hideCapturedBy ?? false,
          b.flowOwner ?? null,
          await ownerUser(tx, b.flowOwner),
        ],
      );
      await tx.audit("teams.channel_created", "teams_channel", id, {
        eventId: b.eventId,
        cardTypes: b.cardTypes,
        language: b.language,
        hideCapturedBy: b.hideCapturedBy ?? false,
        flowOwner: !!b.flowOwner,
      });
      return (await tx.q(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, id])).rows[0];
    });
    return c.json(out(row), 201);
  });

  app.patch("/api/teams/channels/:id", async (c) => {
    const b = await body(c, TeamsChannelPatch);
    const { p, r } = await channelFor(c);
    if (b.version !== undefined && b.version !== r.version)
      fail(409, "changed meanwhile; reload", { version: r.version });
    const row = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        `update teams_channel set name = coalesce($3, name), card_types = coalesce($4, card_types), language = coalesce($5, language), mentions = coalesce($6, mentions),
           digest_time = coalesce($7::time, digest_time), hide_captured_by = coalesce($8, hide_captured_by),
           flow_owner = case when $9 then $10 else flow_owner end, flow_owner_user_id = case when $9 then $11::uuid else flow_owner_user_id end,
           updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2`,
        [
          p.tenantId,
          r.id,
          b.name ?? null,
          b.cardTypes ? [...new Set(b.cardTypes)] : null,
          b.language ?? null,
          b.mentions ?? null,
          b.digestTime ?? null,
          b.hideCapturedBy ?? null,
          b.flowOwner !== undefined,
          b.flowOwner ?? null,
          b.flowOwner !== undefined ? await ownerUser(tx, b.flowOwner) : null,
        ],
      );
      await tx.audit("teams.channel_updated", "teams_channel", r.id, {
        fields: Object.keys(b)
          .filter((k) => k !== "version")
          .sort(),
      });
      return (await tx.q(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, r.id])).rows[0];
    });
    return c.json(out(row));
  });

  app.put("/api/teams/channels/:id/url", async (c) => {
    const b = await body(c, TeamsUrlBody);
    const { p, r } = await channelFor(c);
    validUrl(b.url);
    const row = await db.command(ctxOf(c, p), async (tx) => {
      const sealed = await svc.sealUrl(tx, r.id, b.url);
      // a new flow: not confirmed yet, no cooldown or Retry-After of the old one
      await tx.q(
        "update teams_channel set url_sealed = $3, url_tail = $4, confirmed_at = null, last_test_at = null, retry_after_until = null, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [p.tenantId, r.id, sealed, urlTail(b.url)],
      );
      await tx.audit("teams.channel_url_rotated", "teams_channel", r.id, { tail: urlTail(b.url) });
      return (await tx.q(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, r.id])).rows[0];
    });
    return c.json(out(row));
  });

  app.delete("/api/teams/channels/:id", async (c) => {
    const { p, r } = await channelFor(c);
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q("delete from teams_channel where tenant_id = $1 and id = $2", [p.tenantId, r.id]);
      await tx.audit("teams.channel_deleted", "teams_channel", r.id, { eventId: r.event_id });
    });
    return c.json({ deleted: true });
  });

  app.post("/api/teams/channels/:id/test", async (c) => {
    const { p, r } = await channelFor(c);
    const now = svc.now();
    const pol = svc.policy;
    // a pending 429 holds the channel; after a failed test the next one waits
    if (r.retry_after_until && new Date(r.retry_after_until).getTime() > now)
      return c.json({ ok: false, status: null, reason: "rate_limited", mention: false, channel: out(r) });
    if (r.last_test_at && new Date(r.last_test_at).getTime() > now - pol.testCooldownMs)
      return c.json({ ok: false, status: null, reason: "cooldown", mention: false, channel: out(r) });
    const inWindow = (
      await db.read(p.tenantId, (q) =>
        q.query(
          "select count(*)::int as n from teams_post where tenant_id = $1 and channel_id = $2 and status = 'sent' and sent_at > $3",
          [p.tenantId, r.id, new Date(now - pol.windowMs)],
        ),
      )
    ).rows[0].n;
    if (inWindow >= pol.windowPosts)
      return c.json({ ok: false, status: null, reason: "rate_limited", mention: false, channel: out(r) });
    // with key-account mentions on, the test card @mentions the sender, so the admin sees whether it resolves
    const uid = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
    const me = r.mentions && r.card_types.includes("key_account") && uid ? await svc.memberName(p.tenantId, uid) : null;
    const mention = me?.teamsAddress ? { name: me.name, teamsAddress: me.teamsAddress } : null;
    const card = renderCard(
      { kind: "test", channel: r.name, cardTypes: r.card_types, url: consoleLink(d.consoleUrl, "/teams"), mention },
      r.language,
    );
    const res = await svc.post(p.tenantId, r.id, r.url_sealed, card.body);
    const ok = res.kind === "ok";
    const reason = ok ? null : res.kind === "broken" ? res.code : res.kind === "rate" ? "http_429" : res.error;
    const status = "status" in res ? res.status : null;
    const row = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "insert into teams_post (tenant_id, channel_id, kind, dedupe_key, status, attempts, http_status, last_error, bytes, sent_at) values ($1, $2, 'test', $3, $4, 1, $5, $6, $7, $8)",
        [
          p.tenantId,
          r.id,
          `test:${randomUUID()}`,
          ok ? "sent" : "dead",
          status,
          reason,
          card.bytes,
          ok ? new Date(svc.now()) : null,
        ],
      );
      await tx.q("update teams_channel set last_test_at = $3 where tenant_id = $1 and id = $2", [
        p.tenantId,
        r.id,
        ok ? null : new Date(svc.now()),
      ]);
      if (ok) await svc.markWorking(tx, r.id);
      else {
        await tx.q("update teams_channel set last_failure_at = $3, last_error = $4 where tenant_id = $1 and id = $2", [
          p.tenantId,
          r.id,
          new Date(svc.now()),
          reason,
        ]);
        if (res.kind === "broken") await svc.markBroken(tx, r.id, res.code, res.code);
        if (res.kind === "rate") await svc.holdChannel(tx, r.id, svc.now() + res.retryAfterMs);
      }
      await tx.audit("teams.test_card", "teams_channel", r.id, { ok, status, reason, mention: !!mention });
      return (await tx.q(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, r.id])).rows[0];
    });
    return c.json({ ok, status, reason, mention: ok && !!mention, channel: out(row) });
  });

  // "Delivered to Microsoft" (the flow answered 2xx) becomes "Confirmed visible" only when an
  // admin saw the card in Teams. leadfair cannot see the channel itself; real silent-failure detection needs a check
  // on an E3 test tenant.
  app.post("/api/teams/channels/:id/confirm", async (c) => {
    const b = await body(c, TeamsConfirmBody);
    const { p, r } = await channelFor(c);
    if (r.status !== "working" || !r.last_success_at) fail(409, "no card delivered yet; send a test card first");
    const row = await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "update teams_channel set confirmed_at = now(), dropped = 0, mentions = case when $3::boolean is false then false else mentions end, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [p.tenantId, r.id, b.mentionWorks ?? null],
      );
      await tx.audit("teams.channel_confirmed", "teams_channel", r.id, { mentionWorks: b.mentionWorks ?? null });
      return (await tx.q(`${SELECT} where c.tenant_id = $1 and c.id = $2`, [p.tenantId, r.id])).rows[0];
    });
    return c.json(out(row));
  });
}
