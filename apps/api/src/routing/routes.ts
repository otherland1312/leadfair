// @relation(US-344, scope=file)
// Routing rules, the "needs owner" queue and one-click assignment. The rule
// evaluation itself runs in the database (0751 _lc_route, every write path). Rules are shown as
// sentences ("PLZ 30000–31999 → m.schulz@kessler.example"). Authorisation:
//   - event rules and assignments: event.update in the event's scope (event manager, admin, owner)
//   - workspace-wide rules (no event): integration.manage (owner, admin)
//   - an owner must be a member of the workspace with access to the event (membership event scopes)
import { z } from "zod";
import type { Db, Queryable } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { inEventScope, visibleEvents } from "@leadfair/policy";
import * as repo from "../repo.ts";
import { levelOut, type RatingLevel } from "../rating.ts";
import type { RouteHelpers } from "../crm/routes.ts";
import type { App, Ctx } from "../http/index.ts";

export const RuleInput = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("key_account"),
    names: z.array(z.string().max(200).trim().min(1)).max(500).default([]),
    domains: z.array(z.string().max(200).trim().min(3)).max(500).default([]),
    ownerUserId: z.string().uuid(),
  }),
  z.object({
    kind: z.literal("postcode"),
    country: z.string().max(60).trim().min(2).nullable().default(null),
    from: z
      .string()
      .trim()
      .regex(/^[0-9A-Za-z]{2,10}$/),
    to: z
      .string()
      .trim()
      .regex(/^[0-9A-Za-z]{2,10}$/),
    ownerUserId: z.string().uuid(),
  }),
  z.object({
    kind: z.literal("country"),
    countries: z.array(z.string().max(60).trim().min(2)).min(1).max(250),
    ownerUserId: z.string().uuid(),
  }),
]);
export type RuleInput = z.infer<typeof RuleInput>;

/** the rule as a sentence */
export function ruleSentence(kind: string, match: any, owner: string): string {
  if (kind === "key_account") {
    const what = [...(match.names ?? []), ...(match.domains ?? [])];
    return `Key account ${what.slice(0, 5).join(", ")}${what.length > 5 ? ` and ${what.length - 5} more` : ""} → ${owner}`;
  }
  if (kind === "postcode") return `${match.country ? `${match.country} ` : ""}PLZ ${match.from}–${match.to} → ${owner}`;
  return `Country ${(match.countries ?? []).join(", ")} → ${owner}`;
}

async function memberWithAccess(q: Queryable, tenantId: string, userId: string, eventId: string | null) {
  const m = (
    await q.query(
      "select m.role, m.event_scopes, u.email, u.display_name from membership m join app_user u on u.id = m.user_id where m.tenant_id = $1 and m.user_id = $2",
      [tenantId, userId],
    )
  ).rows[0];
  // read-only roles never own conversations
  if (!m || !["owner", "admin", "event_manager", "booth_staff", "expert"].includes(m.role)) return null;
  const ok =
    !eventId ||
    m.role === "owner" ||
    m.role === "admin" ||
    m.event_scopes === null ||
    (m.event_scopes as string[]).includes(eventId);
  // the label people read is the display name, else the e-mail
  return ok
    ? {
        email: (m.email as string | null) ?? userId,
        label: (m.display_name as string | null) ?? (m.email as string | null) ?? userId,
        role: m.role as string,
      }
    : null;
}

export function registerRoutingRoutes(app: App, d: { db: Db; jobs: JobRunner }, h: RouteHelpers) {
  const { db } = d;
  const { need, body, fail, ctxOf } = h;

  const scopeOf = (c: Ctx, eventId: string | null) => {
    if (eventId) {
      if (!repo.isUuid(eventId)) fail(400, "bad event id");
      return need(c, "event.update", { eventId });
    }
    return need(c, "integration.manage");
  };

  app.get("/api/routing-rules", async (c) => {
    const eventId = c.req.query("event") ?? null;
    const p = scopeOf(c, eventId);
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select r.id, r.event_id, r.kind, r.position, r.match, r.owner_user_id, u.email from routing_rule r left join app_user u on u.id = r.owner_user_id
         where r.tenant_id = $1 and (r.event_id is not distinct from $2::uuid or ($2::uuid is not null and r.event_id is null))
         order by (r.event_id is null), case r.kind when 'key_account' then 0 when 'postcode' then 1 else 2 end, r.position`,
          [p.tenantId, eventId],
        ),
      )
    ).rows;
    return c.json(
      rows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        kind: r.kind,
        position: r.position,
        match: r.match,
        ownerUserId: r.owner_user_id,
        owner: r.email,
        sentence: ruleSentence(r.kind, r.match, r.email ?? "?"),
        inherited: eventId !== null && r.event_id === null,
      })),
    );
  });

  /** the event's routing fallback ("Capturer owns unmatched leads") */
  app.get("/api/routing/settings", async (c) => {
    const eventId = c.req.query("event") ?? null;
    if (!eventId) fail(400, "event id required");
    const p = scopeOf(c, eventId);
    const ev = (
      await db.read(p.tenantId, (q) =>
        q.query("select capturer_owns_unmatched from event where tenant_id = $1 and id = $2", [p.tenantId, eventId]),
      )
    ).rows[0];
    if (!ev) fail(404, "event not found");
    return c.json({ eventId, capturerOwnsUnmatched: ev.capturer_owns_unmatched === true });
  });

  /** replace the rule set of one scope (an event, or the workspace); conversations are routed again */
  app.put("/api/routing-rules", async (c) => {
    const b = await body(c, RoutingRulesBody);
    const p = scopeOf(c, b.eventId);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      if (b.eventId && !(await repo.getEvent(tx.client, p.tenantId, b.eventId))) fail(404, "event not found");
      const owners = new Map<string, string>();
      for (const r of b.rules) {
        const m = owners.has(r.ownerUserId)
          ? { email: owners.get(r.ownerUserId)! }
          : await memberWithAccess(tx.client, p.tenantId, r.ownerUserId, b.eventId);
        if (!m) fail(422, "owner is not a member with access to this event", { ownerUserId: r.ownerUserId });
        owners.set(r.ownerUserId, m!.email);
      }
      await tx.q("delete from routing_rule where tenant_id = $1 and event_id is not distinct from $2::uuid", [
        p.tenantId,
        b.eventId,
      ]);
      const saved: { kind: string; sentence: string }[] = [];
      for (const [i, r] of b.rules.entries()) {
        const norm = async (fn: "_lc_norm_company" | "_lc_norm_domain" | "_lc_country_code", xs: string[]) =>
          (
            await tx.q(
              `select coalesce(jsonb_agg(distinct v) filter (where v is not null), '[]'::jsonb) as v from (select ${fn}(x) as v from unnest($1::text[]) x) t`,
              [xs],
            )
          ).rows[0].v as string[];
        const match =
          r.kind === "key_account"
            ? { names: await norm("_lc_norm_company", r.names), domains: await norm("_lc_norm_domain", r.domains) }
            : r.kind === "postcode"
              ? {
                  country: r.country
                    ? ((await norm("_lc_country_code", [r.country]))[0] ?? r.country.toUpperCase())
                    : null,
                  from: r.from,
                  to: r.to,
                }
              : { countries: await norm("_lc_country_code", r.countries) };
        if (r.kind === "key_account" && !match.names!.length && !match.domains!.length)
          fail(422, "a key account rule needs a company name or a domain");
        if (r.kind === "country" && !match.countries!.length) fail(422, "unknown country", { countries: r.countries });
        if (r.kind === "postcode" && (r.from.length !== r.to.length || r.from > r.to))
          fail(422, "postal code range: from and to need the same length and from <= to", { from: r.from, to: r.to });
        await tx.q(
          "insert into routing_rule (tenant_id, event_id, kind, position, match, owner_user_id, created_by) values ($1, $2, $3, $4, $5, $6, $7)",
          [p.tenantId, b.eventId, r.kind, i, match, r.ownerUserId, p.ref],
        );
        saved.push({ kind: r.kind, sentence: ruleSentence(r.kind, match, owners.get(r.ownerUserId)!) });
      }
      if (b.capturerOwnsUnmatched !== undefined) {
        if (!b.eventId) fail(422, "the capturer fallback is set per event");
        await tx.q("update event set capturer_owns_unmatched = $3 where tenant_id = $1 and id = $2", [
          p.tenantId,
          b.eventId,
          b.capturerOwnsUnmatched,
        ]);
      }
      const rerouted = (await tx.q("select _lc_reroute($1, $2) as n", [p.tenantId, b.eventId])).rows[0].n as number;
      await tx.audit("routing.rules_saved", "event", b.eventId ?? "*", {
        rules: b.rules.length,
        kinds: b.rules.map((r) => r.kind),
        rerouted,
        ...(b.capturerOwnsUnmatched !== undefined ? { capturerOwnsUnmatched: b.capturerOwnsUnmatched } : {}),
      });
      return { rules: saved, rerouted };
    });
    return c.json(out);
  });

  // @relation(US-344-AC2, scope=range_start)
  /** Conversations no rule matched */
  app.get("/api/routing/needs-owner", async (c) => {
    const eventId = c.req.query("event");
    if (eventId && !repo.isUuid(eventId)) fail(400, "bad event id");
    const p = eventId ? need(c, "event.update", { eventId }) : need(c, "event.update");
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select l.id, l.event_id, l.contact, l.rating, l.intention, l.captured_at, l.owner_label,
                lc_rating_index(e.rating, l.rating) as rating_index, lc_rating_level(e.rating, l.rating) as rating_level
         from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
         where l.tenant_id = $1 and l.owner_source = 'unrouted' and l.deleted_at is null and l.status <> 'discarded'
           and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
         order by l.captured_at desc limit 500`,
          [p.tenantId, visibleEvents(p), eventId ?? null],
        ),
      )
    ).rows;
    return c.json(
      rows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        name: [r.contact?.firstName, r.contact?.lastName].filter(Boolean).join(" "),
        company: r.contact?.company ?? null,
        zip: r.contact?.zip ?? null,
        country: r.contact?.country ?? null,
        rating: r.rating,
        ratingLevel: levelOut(r.rating_level as RatingLevel | null, r.rating_index as number | null),
        intention: r.intention,
        capturedAt: new Date(r.captured_at).toISOString(),
        currentOwner: r.owner_label,
      })),
    );
  });
  // @relation(US-344-AC2, scope=range_end)

  /** one-click assignment: a person's choice, never changed by routing again */
  app.post("/api/leads/:id/owner", async (c) => {
    const id = c.req.param("id")!;
    const b = await body(c, LeadOwnerBody);
    const p0 = need(c, "event.update");
    const pre = repo.isUuid(id) ? await db.read(p0.tenantId, (q) => repo.getLead(q, p0.tenantId, id)) : null;
    if (!pre) fail(404, "not found");
    const p = need(c, "event.update", { eventId: pre!.eventId });
    if (!inEventScope(p, pre!.eventId)) fail(404, "not found");
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const m = await memberWithAccess(tx.client, p.tenantId, b.ownerUserId, pre!.eventId);
      if (!m) fail(422, "owner is not a member with access to this event");
      const r = await tx.q(
        "update lead set owner_user_id = $3, owner_label = left($4, 200), owner_source = 'manual', owner_rule_id = null, updated_at = now() where tenant_id = $1 and id = $2 and deleted_at is null returning completed_at",
        [p.tenantId, id, b.ownerUserId, m!.label],
      );
      if (!r.rowCount) fail(404, "not found");
      await tx.audit("lead.owner_assigned", "lead", id, { ownerUserId: b.ownerUserId, via: "needs-owner" });
      // a lead already in the CRM is pushed again by the 0752 trigger, with the owner field as a guarded correction
      return { id, ownerUserId: b.ownerUserId, owner: m!.email, ownerSource: "manual" };
    });
    return c.json(out);
  });
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** PUT /api/routing-rules */
export const RoutingRulesBody = z.object({
  eventId: z.string().uuid().nullable().default(null),
  rules: z.array(RuleInput).max(500),
  // @relation(US-344, scope=range_start)
  /** Per event, when no rule matches the capturing member owns the conversation (default off) */
  capturerOwnsUnmatched: z.boolean().optional(),
  // @relation(US-344, scope=range_end)
});
/** POST /api/leads/:id/owner */
export const LeadOwnerBody = z.object({ ownerUserId: z.string().uuid() });
