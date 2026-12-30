// @relation(US-241, US-344, US-417, scope=file)
// Handing conversations to colleagues.
//   - phone: the queued `handover` mutation of the sync upload (sync contract 1.6 §4), applied here inside
//     the batch's savepoint: who may hand over (`canHandOver`: capturer, current owner or a manager of the event),
//     who may receive (`ownerCandidate`: the owner rule plus an active membership), the owner set as a manual
//     choice (routing never changes it again), the optional note as a team note entry, one audit row.
//   - console: GET  /api/members/:userId/handover-preview?event=&to=  counts per event (+ events the
//                                                                               receiver cannot take, with the reason)
//                       POST /api/members/:userId/handover {toUserId, eventId}  every open conversation of that member
//                                                                               in one step, audited per conversation
//                                                                               and once as a summary
//                       GET  /api/handover/former-owners?event=                 people no longer on the team who still
//                                                                               own open conversations
// Both paths set the last hand-over on the conversation (handed_by_*, handed_at, handover_note_id): the team view
// carries it to the new owner's phone (local notification + "Handed to you"). The CRM owner follows through
// the existing guarded path (0752 trigger on owner_user_id: '@owner' correction, or the pending push).
import { z } from "zod";
import type { Db, Queryable, Tx } from "@leadfair/db";
import { OWNER_ROLES, canHandOver, inEventScope, visibleEvents, type Role } from "@leadfair/policy";
import type { Applied, HandoverInput, HandoverStore, Mutation, Refusal } from "@leadfair/sync-core";
import type { Principal } from "../auth/principal.ts";
import type { RouteHelpers } from "../crm/routes.ts";
import * as repo from "../repo.ts";
import type { App, Ctx } from "../http/index.ts";

export type OwnerCandidate = { ok: true; label: string; email: string | null } | { ok: false; reason: string };

// @relation(US-344, scope=range_start)
/**
 * Whether `userId` may own conversations of `eventId`: a member of the workspace with a role that owns
 * (OWNER_ROLES, m11), access to the event (owners / admins: every event), approved and not ended.
 */
export async function ownerCandidate(
  q: Queryable,
  tenantId: string,
  userId: string,
  eventId: string,
): Promise<OwnerCandidate> {
  const m = (
    await q.query(
      `select m.role, m.event_scopes, m.pending_since, m.access_until, u.email, u.display_name from membership m join app_user u on u.id = m.user_id
       where m.tenant_id = $1 and m.user_id = $2`,
      [tenantId, userId],
    )
  ).rows[0];
  if (!m) return { ok: false, reason: "not a member of this workspace (any more)" };
  if (!OWNER_ROLES.has(m.role as Role)) return { ok: false, reason: `the role ${m.role} cannot own conversations` };
  if (!inEventScope({ role: m.role as Role, eventScopes: m.event_scopes as string[] | null }, eventId))
    return { ok: false, reason: "has no access to this event" };
  if (m.pending_since) return { ok: false, reason: "joined by the event QR and is not approved yet" };
  if (m.access_until && new Date(m.access_until).getTime() <= Date.now())
    return { ok: false, reason: "their access to the workspace has ended" };
  return {
    ok: true,
    label: ((m.display_name as string | null) ?? (m.email as string | null) ?? userId).slice(0, 200),
    email: (m.email as string | null) ?? null,
  };
}
// @relation(US-344, scope=range_end)

/** The label a hand-over shows as "X handed you …": the login's display name, else its e-mail, else the principal label. */
async function handerLabel(q: Queryable, p: Principal): Promise<{ userId: string | null; label: string }> {
  const userId = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
  if (userId) {
    const u = (await q.query("select coalesce(display_name, email) as l from app_user where id = $1", [userId]))
      .rows[0];
    if (u?.l) return { userId, label: String(u.l).slice(0, 200) };
  }
  return { userId, label: (p.label || p.ref).slice(0, 200) };
}

/** The sync upload's hand-over store (entity "handover"; sync contract 1.6 §4). */
export function handoverStore(tx: Tx, p: Principal, deviceId: string): HandoverStore {
  const t = tx.ctx.tenantId;
  return {
    async apply(m: Mutation, h: HandoverInput): Promise<Applied | Refusal> {
      const l = (
        await tx.q(
          "select id, event_id, captured_by_principal, owner_user_id, deleted_at, erased_at, status from lead where tenant_id = $1 and id = $2 for update",
          [t, m.id],
        )
      ).rows[0];
      if (!l) return { code: "unknown_lead", reason: "this workspace has no such conversation", retryable: false };
      if (l.erased_at)
        return { code: "erased", reason: "the conversation was erased; the phone drops its copy", retryable: false };
      if (l.deleted_at || l.status === "discarded")
        return { code: "forbidden", reason: "the conversation was deleted", retryable: false };
      const by = await handerLabel(tx.client, p);
      if (
        !canHandOver(p, p.ref, by.userId, {
          eventId: l.event_id,
          capturedByPrincipal: l.captured_by_principal,
          ownerUserId: l.owner_user_id,
        })
      )
        return {
          code: "forbidden",
          reason: "only the person who captured or owns this conversation, or the event's managers, hand it over",
          retryable: false,
        };
      const to = await ownerCandidate(tx.client, t, h.toUserId, l.event_id);
      if (!to.ok)
        return {
          code: "owner_not_allowed",
          reason: `this colleague cannot take the conversation: ${to.reason}`,
          retryable: false,
        };
      const same = l.owner_user_id === h.toUserId;
      if (!same) {
        await tx.q(
          `update lead set owner_user_id = $3, owner_label = left($4, 200), owner_source = 'manual', owner_rule_id = null,
             handed_by_user_id = $5, handed_by_label = $6, handed_at = now(), handover_note_id = $7, updated_at = now()
           where tenant_id = $1 and id = $2`,
          [t, m.id, h.toUserId, to.label, by.userId, by.label, h.noteId],
        );
        await tx.audit("lead.handed_over", "lead", m.id, {
          from: l.owner_user_id ?? null,
          to: h.toUserId,
          via: "phone",
          device: deviceId,
          note: !!h.note,
        });
      }
      // after the owner: the owner change queues the guarded CRM push first, the entry rides on it (0752 trigger)
      if (h.note && h.noteId) {
        // the note is an ordinary team entry of the log: the new owner reads it with the conversation
        await tx.q(
          `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, version, visibility)
           values ($1, $2, $3, $4, $5, $6, $7, now(), $8, $9, 1, 'team') on conflict (tenant_id, id) do nothing`,
          [
            t,
            h.noteId,
            m.id,
            p.ref,
            by.userId,
            (p.label || "unknown").slice(0, 200),
            h.note,
            h.hlc,
            { leadId: h.hlc, createdAt: h.hlc, body: h.hlc },
          ],
        );
        await tx.audit("note.added", "note_entry", h.noteId, { via: "handover", device: deviceId, leadId: m.id });
      }
      return {
        mutation_id: m.mutation_id,
        id: m.id,
        version: 0,
        created: false,
        conflicts: 0,
        dropped: [],
        replayed: false,
      };
    },
  };
}

// ---------------------------------------------------------------- console

// @relation(US-417, scope=range_start)
/** POST /api/members/:userId/handover */
export const MemberHandoverBody = z
  .object({
    toUserId: z.string().uuid(),
    /** null = every event of the caller's scope */
    eventId: z.string().uuid().nullable().default(null),
  })
  .strict();
// @relation(US-417, scope=range_end)

const OPEN = "l.deleted_at is null and l.erased_at is null and l.status <> 'discarded'";

export function registerHandoverRoutes(app: App, d: { db: Db }, h: RouteHelpers) {
  const { db } = d;
  const { need, body, fail, ctxOf } = h;

  /** the caller's events for this request: one (event.update in it) or every event they manage */
  const scope = (c: Ctx, eventId: string | null | undefined) => {
    if (eventId) {
      if (!repo.isUuid(eventId)) fail(400, "bad event id");
      return { p: need(c, "event.update", { eventId }), events: [eventId] as readonly string[] | null };
    }
    const p = need(c, "event.update");
    return { p, events: visibleEvents(p) };
  };

  const counts = (q: Queryable, tenantId: string, from: string, events: readonly string[] | null) =>
    q.query(
      `select l.event_id, e.name, count(*)::int as n from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
       where l.tenant_id = $1 and l.owner_user_id = $2 and ${OPEN} and ($3::uuid[] is null or l.event_id = any($3))
       group by l.event_id, e.name order by e.name`,
      [tenantId, from, events],
    );

  app.get("/api/members/:userId/handover-preview", async (c) => {
    const from = c.req.param("userId");
    if (!repo.isUuid(from)) fail(404, "not found");
    const to = c.req.query("to");
    if (to !== undefined && !repo.isUuid(to)) fail(400, "bad receiver id");
    const { p, events } = scope(c, c.req.query("event"));
    const out = await db.read(p.tenantId, async (q) => {
      const rows = (await counts(q, p.tenantId, from, events)).rows;
      const perEvent = [];
      for (const r of rows) {
        const blocked = to ? await ownerCandidate(q, p.tenantId, to, r.event_id) : null;
        perEvent.push({
          eventId: r.event_id as string,
          eventName: r.name as string,
          count: r.n as number,
          ...(blocked && !blocked.ok ? { blocked: blocked.reason } : {}),
        });
      }
      return { perEvent, total: perEvent.reduce((n, e) => n + e.count, 0) };
    });
    return c.json(out);
  });

  app.post("/api/members/:userId/handover", async (c) => {
    const from = c.req.param("userId");
    if (!repo.isUuid(from)) fail(404, "not found");
    const b = await body(c, MemberHandoverBody);
    const { p, events } = scope(c, b.eventId);
    if (b.toUserId === from) fail(422, "pick another colleague: they already own these conversations");
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const rows = (await counts(tx.client, p.tenantId, from, events)).rows;
      const blocked: { eventId: string; eventName: string; reason: string }[] = [];
      const labels = new Map<string, string>();
      for (const r of rows) {
        const cand = await ownerCandidate(tx.client, p.tenantId, b.toUserId, r.event_id);
        if (!cand.ok) blocked.push({ eventId: r.event_id, eventName: r.name, reason: cand.reason });
        else labels.set(r.event_id, cand.label);
      }
      if (blocked.length) fail(422, "the colleague cannot take the conversations of every event", { blocked });
      const by = await handerLabel(tx.client, p);
      // one step: every open conversation of the member in these events, one hand-over time (the phones group by it)
      const moved = (
        await tx.q(
          `update lead l set owner_user_id = $3, owner_label = left(coalesce((select coalesce(u.display_name, u.email) from app_user u where u.id = $3), l.owner_label), 200),
             owner_source = 'manual', owner_rule_id = null, handed_by_user_id = $5, handed_by_label = $6, handed_at = now(), handover_note_id = null, updated_at = now()
           where l.tenant_id = $1 and l.owner_user_id = $2 and ${OPEN} and ($4::uuid[] is null or l.event_id = any($4))
           returning l.id, l.event_id`,
          [p.tenantId, from, b.toUserId, events, by.userId, by.label],
        )
      ).rows as { id: string; event_id: string }[];
      for (const r of moved)
        await tx.audit("lead.handed_over", "lead", r.id, {
          from,
          to: b.toUserId,
          via: "console_bulk",
          eventId: r.event_id,
        });
      const perEvent = rows.map((r) => ({
        eventId: r.event_id as string,
        eventName: r.name as string,
        count: moved.filter((x) => x.event_id === r.event_id).length,
      }));
      await tx.audit("member.conversations_handed_over", "membership", from, {
        to: b.toUserId,
        count: moved.length,
        events: perEvent.map((e) => ({ eventId: e.eventId, count: e.count })),
      });
      return { moved: moved.length, perEvent };
    });
    return c.json(out);
  });

  /** owners of open conversations who are no longer active members (removed, access ended), for the team page */
  app.get("/api/handover/former-owners", async (c) => {
    const { p, events } = scope(c, c.req.query("event"));
    const rows = await db.read(p.tenantId, (q) =>
      q.query(
        `select l.owner_user_id, max(l.owner_label) as label, count(*)::int as n from lead l
         where l.tenant_id = $1 and l.owner_user_id is not null and ${OPEN} and ($2::uuid[] is null or l.event_id = any($2))
           and not exists (select 1 from membership m where m.tenant_id = l.tenant_id and m.user_id = l.owner_user_id
                           and (m.access_until is null or m.access_until > now()))
         group by l.owner_user_id order by 2`,
        [p.tenantId, events],
      ),
    );
    return c.json(
      rows.rows.map((r) => ({
        userId: r.owner_user_id as string,
        label: r.label as string | null,
        count: r.n as number,
      })),
    );
  });
}
