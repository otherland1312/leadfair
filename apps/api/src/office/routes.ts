// @relation(US-205b, scope=file)
// Console office: nav counts, the office grid, the lead page extras (capturer by
// name, rating / type / intention / owner, note log, card image, AI provenance per field), review
// "Low confidence" with the card, "Same person?" combined per pair, and the console delete with its case.
// Authorisation is the policy gate of every route (need), event scopes and own-leads-only for booth roles.
// Writes that exist elsewhere are reused, not copied: inline edit = PATCH /v1/leads/{id} (guard,
// field clocks for the phones); review decisions = POST /api/leads/:id/review and /api/review-items/:id/decision;
// owner = POST /api/leads/:id/owner; CRM error fixes = POST /api/sync-errors/:leadId/fix.
import { z } from "zod";
import { can, inEventScope, readsOwnLeadsOnly, visibleEvents } from "@leadfair/policy";
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import * as repo from "../repo.ts";
import { readCardImage } from "../jobs/pipeline.ts";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { CAPTURER_COLS, CAPTURER_JOINS, capturedByName } from "./names.ts";
import { GridQuery, gridRows } from "./grid.ts";
import { resolveLevel, ratingConfigOf, scaleOut } from "../rating.ts";
import { deleteCaseOf, deleteConversation } from "./delete.ts";
import { sameScopedSuggestions, type Suggestion } from "./same-person.ts";

export interface OfficeDeps {
  db: Db;
  jobs: JobRunner;
  hashSecret: string;
  /** opens the card image sealed after the CRM push */
  keyring?: Parameters<typeof readCardImage>[0];
}

/** confidence in words (sentences, not codes); the number stays beside it */
export const confidenceWord = (c: number | null | undefined) =>
  typeof c !== "number" ? "unknown" : c >= 0.9 ? "sure" : c >= 0.7 ? "likely" : "unsure";
const LOW = 0.9;
const DATA_URL = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/;

export function registerOfficeRoutes(app: App, d: OfficeDeps, h: RouteHelpers) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;

  /** a lead the caller may read in full (event scope; booth roles: own leads only) */
  async function readable(c: Ctx, action: "lead.read" | "lead.update" | "review.decide" = "lead.read") {
    need(c, "console.access"); // the office API is the console's; booth roles use the phone
    const p = need(c, action);
    const id = uuidParam(c, "id");
    const row = await db.read(p.tenantId, (q) => repo.getLead(q, p.tenantId, id));
    if (
      !row ||
      !can(p, action, { eventId: row.eventId }).allow ||
      (readsOwnLeadsOnly(p) && row.capturedByPrincipal !== p.ref)
    )
      fail(404, "not found");
    return { p, row: row! };
  }

  // ---------------------------------------------------------------- NavCount
  app.get("/api/console/counts", async (c) => {
    const p = need(c, "console.access");
    const eventId = c.req.query("eventId") ?? null;
    if (
      eventId &&
      (!repo.isUuid(eventId) ||
        !inEventScope(p, eventId) ||
        !(await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, eventId))))
    )
      fail(404, "not found");
    const vis = visibleEvents(p);
    const out: { review?: number; syncErrors?: number; needsOwner?: number; teamsBroken?: number } = {};
    await db.read(p.tenantId, async (q) => {
      const n = async (sql: string) => Number((await q.query(sql, [p.tenantId, vis, eventId])).rows[0]?.n ?? 0);
      const scope = "($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)";
      if (can(p, "review.read").allow) {
        // one per conversation that waits for a decision (a pair's local + CRM items are one card)
        out.review = await n(`select count(*)::int as n from (
            select l.id from lead l where l.tenant_id = $1 and l.deleted_at is null and l.status = 'needs_review' and ${scope}
            union select ri.subject_id from review_item ri join lead l on l.tenant_id = ri.tenant_id and l.id = ri.subject_id where ri.tenant_id = $1 and ri.status = 'open' and l.deleted_at is null and ${scope}
            union select s.lead_id from person_suggestion s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id where s.tenant_id = $1 and s.resolved_at is null and l.deleted_at is null and l.status <> 'discarded' and l.person_id is distinct from s.person_id and ${scope}
          ) x`);
      }
      if (can(p, "sync.read").allow)
        out.syncErrors = await n(
          `select count(*)::int as n from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id where s.tenant_id = $1 and s.target = 'crm' and s.status = 'error' and l.deleted_at is null and ${scope}`,
        );
      if (can(p, "event.update").allow)
        out.needsOwner = await n(
          `select count(*)::int as n from lead l where l.tenant_id = $1 and l.owner_source = 'unrouted' and l.deleted_at is null and l.status <> 'discarded' and ${scope}`,
        );
      // paused Teams channels, the same set as the Teams page's banner (GET /api/teams/channels:
      // the caller's event scope; workspace-wide channels only for unscoped callers; not narrowed by the selected event)
      if (can(p, "teams.manage").allow)
        out.teamsBroken = Number(
          (
            await q.query(
              "select count(*)::int as n from teams_channel c where c.tenant_id = $1 and c.status = 'broken' and ($2::uuid[] is null or c.event_id = any($2))",
              [p.tenantId, vis],
            )
          ).rows[0]?.n ?? 0,
        );
    });
    return c.json(out);
  });

  // @relation(US-301, scope=range_start)
  // ---------------------------------------------------------------- grid
  app.get("/api/office/leads", async (c) => {
    need(c, "console.access");
    const p = need(c, "lead.read");
    const parsed = GridQuery.safeParse(c.req.query());
    if (!parsed.success) fail(400, "invalid query", { issues: parsed.error!.issues });
    const f = parsed.data!;
    if (f.event && !inEventScope(p, f.event)) return c.json({ total: 0, items: [], perPerson: false });
    return c.json(await db.read(p.tenantId, (q) => gridRows(q, p, f)));
  });
  // @relation(US-301, scope=range_end)

  // @relation(US-315, scope=range_start)
  // ---------------------------------------------------------------- delete (before /:id)
  /** the case per conversation before the confirm (read only) */
  app.get("/api/office/leads/delete-preview", async (c) => {
    need(c, "event.update"); // deleting is the event manager's / CRM admin's, not the reviewer's
    const p = need(c, "lead.update");
    const parsed = Ids.safeParse((c.req.query("ids") ?? "").split(",").filter(Boolean));
    if (!parsed.success) fail(400, "ids: 1 to 200 lead ids");
    const out = await db.read(p.tenantId, async (q) => {
      const rows = (
        await q.query(
          "select id, event_id, captured_by_principal from lead where tenant_id = $1 and id = any($2) and deleted_at is null",
          [p.tenantId, parsed.data],
        )
      ).rows;
      const ok = rows.filter((r) => mayDelete(p, r.event_id));
      const items = [];
      for (const r of ok) items.push((await deleteCaseOf(q, p.tenantId, r.id))!);
      return items;
    });
    return c.json({
      items: out,
      missing: parsed.data!.length - out.length,
      canDeleteCrm: can(p, "integration.manage").allow,
    });
  });
  // @relation(US-315, scope=range_end)

  app.post("/api/office/leads/delete", async (c) => {
    need(c, "event.update"); // deleting is the event manager's (mayDelete below)
    const p = need(c, "lead.update");
    const b = await body(c, ConsoleDeleteBody);
    // deleting CRM records is the CRM admin's call (owner, admin)
    if (b.crm === "delete_written") need(c, "integration.manage");
    const hashKey = repo.tenantHashKey(d.hashSecret, p.tenantId);
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const rows = (
        await tx.q(
          "select id, event_id from lead where tenant_id = $1 and id = any($2) and deleted_at is null for update",
          [p.tenantId, b.ids],
        )
      ).rows;
      const mine = rows.filter((r) => mayDelete(p, r.event_id));
      if (mine.length !== b.ids.length) fail(404, "not found", { missing: b.ids.length - mine.length });
      const done = [];
      for (const r of mine) done.push(await deleteConversation(tx, jobs, r.id, { crm: b.crm, hashKey }));
      return done.filter(Boolean);
    });
    return c.json({ deleted: out.length, items: out });
  });

  // @relation(US-301-AC2, US-405, US-315, scope=range_start)
  // ---------------------------------------------------------------- lead page extras
  app.get("/api/office/leads/:id", async (c) => {
    const { p, row } = await readable(c);
    const hashKey = repo.tenantHashKey(d.hashSecret, p.tenantId);
    const out = await db.read(p.tenantId, async (q) => {
      const l = (
        await q.query(
          `select l.rating, l.contact_type, l.intention, l.owner_user_id, l.owner_label, l.owner_source, l.score, l.status, l.captured_by_principal, (l.card_image is not null or l.card_image_sealed is not null) as has_card, ${CAPTURER_COLS}
         from lead l ${CAPTURER_JOINS} where l.tenant_id = $1 and l.id = $2`,
          [p.tenantId, row.lead.id],
        )
      ).rows[0];
      const ev = await repo.getEvent(q, p.tenantId, row.eventId);
      const notes = (
        await q.query(
          "select id, author_principal, author_label, body, created_at, edited_at from note_entry where tenant_id = $1 and lead_id = $2 and deleted_at is null order by created_at, id",
          [p.tenantId, row.lead.id],
        )
      ).rows;
      const run = (
        await q.query(
          "select id, trigger, at, fields, needs_review from extraction_run where tenant_id = $1 and lead_id = $2 order by at desc limit 1",
          [p.tenantId, row.lead.id],
        )
      ).rows[0];
      const approvedAt = run
        ? (
            await q.query(
              "select max(ts) as at from audit_log where tenant_id = $1 and entity = 'lead' and entity_id = $2 and action = 'lead.review_approved'",
              [p.tenantId, row.lead.id],
            )
          ).rows[0]?.at
        : null;
      const dcase = mayDelete(p, row.eventId) ? await deleteCaseOf(q, p.tenantId, row.lead.id) : null;
      return { l, ev, notes, run, approvedAt, dcase };
    });
    const { l, ev, notes, run, approvedAt, dcase } = out;
    const contact = row.lead.contact as Record<string, string | undefined>;
    // @relation(REQ-NF-060, scope=range_start)
    // Every AI-filled value with its 5 provenance fields, marked until a person confirms it
    const ai = run
      ? Object.entries(run.fields as Record<string, any>)
          .filter(([f]) => typeof contact[f] === "string" && contact[f] !== "")
          .map(([field, m]) => {
            const fromAi = m.vh ? repo.valueHash(hashKey, contact[field]!) === m.vh : true;
            return {
              field,
              value: contact[field]!,
              model: (m.model as string) ?? null,
              provider: (m.route as string) ?? null,
              region: (m.region as string) ?? null,
              promptVersion: (m.promptVersion as string) ?? null,
              confidence: typeof m.confidence === "number" ? m.confidence : null,
              confidenceWord: confidenceWord(m.confidence),
              // edited since (the value is no longer the AI's), or released in review after the run
              confirmed: !fromAi || Boolean(approvedAt && new Date(approvedAt) >= new Date(run.at)),
              needsCheck:
                (run.needs_review as string[]).includes(field) ||
                (typeof m.confidence === "number" && m.confidence < LOW),
            };
          })
      : [];
    // @relation(REQ-NF-060, scope=range_end)
    const scoreConfigured = Boolean(ev?.questionnaire.scoreRules?.length);
    return c.json({
      id: row.lead.id,
      rating: l.rating ?? null,
      // The level on the event's scale (null: unrated, rating switched off, unknown key) and the scale itself
      ratingLevel: resolveLevel(ratingConfigOf(ev?.rating), l.rating),
      ratingScale: scaleOut(ratingConfigOf(ev?.rating)),
      contactType: l.contact_type ?? "prospect",
      intention: l.intention ?? null,
      owner:
        l.owner_user_id && l.owner_source !== "unrouted"
          ? { userId: l.owner_user_id, name: l.owner_label ?? null, source: l.owner_source }
          : null,
      needsOwner: l.owner_source === "unrouted",
      // @relation(US-301-AC2, scope=range_start)
      // The person's name, never a device key or e-mail (the lead page always shows it)
      capturedBy: capturedByName(l),
      // @relation(US-301-AC2, scope=range_end)
      // @relation(US-219-AC5, scope=range_start)
      // The computed score is a hint beside the rating, only when the event configures one
      score: scoreConfigured ? (l.score ?? null) : null,
      // @relation(US-219-AC5, scope=range_end)
      hasCard: Boolean(l.has_card),
      notes: notes.map((n: any) => ({
        id: n.id,
        authorId: n.author_principal,
        authorName: n.author_label,
        body: n.body,
        at: new Date(n.created_at).toISOString(),
        editedAt: n.edited_at ? new Date(n.edited_at).toISOString() : null,
      })),
      ai,
      aiRun: run ? { at: new Date(run.at).toISOString(), trigger: run.trigger } : null,
      deleteCase: dcase,
      can: {
        edit: can(p, "lead.update", { eventId: row.eventId }).allow,
        delete: mayDelete(p, row.eventId),
        deleteCrm: can(p, "integration.manage").allow,
        assign: can(p, "event.update", { eventId: row.eventId }).allow,
      },
    });
  });
  // @relation(US-301-AC2, US-405, US-315, scope=range_end)

  // the card image as a data URL (the console's CSP allows data: images, never blob: or remote)
  app.get("/api/office/leads/:id/card", async (c) => {
    const { p, row } = await readable(c);
    if (!d.keyring) fail(404, "no card image");
    const img = await db.read(p.tenantId, (q) => readCardImage(d.keyring!, q, p.tenantId, row.lead.id));
    if (!img || !DATA_URL.test(img)) fail(404, "no card image");
    c.header("cache-control", "private, no-store");
    return c.json({ dataUrl: img });
  });

  // @relation(US-302, scope=range_start)
  // ---------------------------------------------------------------- Review: low confidence
  app.get("/api/office/review/low-confidence", async (c) => {
    const p = need(c, "review.read");
    const eventId = c.req.query("event") ?? null;
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId)))
      return c.json({ items: [], rule: { autoApply: false } });
    const hashKey = repo.tenantHashKey(d.hashSecret, p.tenantId);
    const rows = (
      await db.read(p.tenantId, (q) =>
        q.query(
          `select l.id, l.event_id, e.name as event_name, l.contact, l.review_reasons, l.captured_at, (l.card_image is not null or l.card_image_sealed is not null) as has_card,
                (select row_to_json(r) from (select x.trigger, x.at, x.fields, x.needs_review from extraction_run x where x.tenant_id = l.tenant_id and x.lead_id = l.id order by x.at desc limit 1) r) as run
         from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
         where l.tenant_id = $1 and l.deleted_at is null and l.status = 'needs_review' and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
         order by l.captured_at limit 200`,
          [p.tenantId, visibleEvents(p), eventId],
        ),
      )
    ).rows;
    return c.json({
      // @relation(REQ-NF-061, scope=range_start)
      // The rule in force, shown on the page. No tenant rule auto-applies AI values today.
      rule: { autoApply: false },
      // @relation(REQ-NF-061, scope=range_end)
      items: rows.map((r) => {
        const contact = (r.contact ?? {}) as Record<string, string | undefined>;
        const fields = Object.entries((r.run?.fields ?? {}) as Record<string, any>)
          .filter(([f]) => f in contact || (r.run?.needs_review ?? []).includes(f))
          .map(([field, m]) => ({
            field,
            value: contact[field] ?? null,
            confidence: typeof m.confidence === "number" ? m.confidence : null,
            confidenceWord: confidenceWord(m.confidence),
            model: m.model ?? null,
            provider: m.route ?? null,
            region: m.region ?? null,
            promptVersion: m.promptVersion ?? null,
            aiValue: contact[field] !== undefined && m.vh ? repo.valueHash(hashKey, contact[field]!) === m.vh : null,
            needsCheck:
              (r.run?.needs_review ?? []).includes(field) || (typeof m.confidence === "number" && m.confidence < LOW),
          }))
          .sort((a, b) => Number(b.needsCheck) - Number(a.needsCheck) || (a.confidence ?? 0) - (b.confidence ?? 0));
        return {
          leadId: r.id,
          eventId: r.event_id,
          eventName: r.event_name,
          contact,
          name: [contact.firstName, contact.lastName].filter(Boolean).join(" "),
          company: contact.company ?? null,
          reasons: r.review_reasons ?? [],
          hasCard: Boolean(r.has_card),
          capturedAt: new Date(r.captured_at).toISOString(),
          fields,
          canDecide: can(p, "review.decide", { eventId: r.event_id }).allow,
        };
      }),
    });
  });
  // @relation(US-302, scope=range_end)

  // @relation(US-311, scope=range_start)
  // ---------------------------------------------------------------- Review: same person?
  async function suggestionsFor(c: Ctx) {
    const p = need(c, "review.read");
    const eventId = c.req.query("event") ?? null;
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId))) return { p, list: [] as Suggestion[] };
    // the review queue as the caller sees it (its candidate scoping applies)
    const res = await app.request(`/api/review-items${eventId ? `?event=${eventId}` : ""}`, { headers: forward(c) });
    if (res.status !== 200) fail(502, "review queue not readable");
    const items = ((await res.json()) as any[])
      .filter((x) => x.type === "dedupe_local" || x.type === "dedupe_crm")
      .map((x) => ({
        id: x.id,
        type: x.type,
        leadId: x.leadId,
        eventId: x.eventId,
        contact: x.lead?.contact ?? {},
        candidates: x.proposal?.candidates ?? [],
      }));
    const list = await db.read(p.tenantId, (q) =>
      sameScopedSuggestions(q, p.tenantId, visibleEvents(p), eventId, items),
    );
    return { p, list };
  }
  // @relation(US-311, scope=range_end)

  app.get("/api/office/review/same-person", async (c) => {
    const { p, list } = await suggestionsFor(c);
    return c.json({
      items: list.map((s) => ({
        ...s,
        refs: undefined,
        canDecide: can(p, "review.decide", { eventId: s.eventId }).allow,
      })),
    });
  });

  app.post("/api/office/review/same-person/decide", async (c) => {
    const b = await body(c, SamePersonDecideBody);
    const { p, list } = await suggestionsFor(c);
    const s = list.find((x) => x.key === b.key);
    if (!s) fail(404, "no such suggestion");
    need(c, "review.decide", { eventId: s!.eventId });
    const results: { ref: string; status: number }[] = [];
    for (const r of s!.refs.filter((x) => x.kind === "review_item")) {
      const decision = b.decision === "different" ? "reject" : r.type === "dedupe_crm" ? "approve" : "merge";
      const res = await app.request(`/api/review-items/${r.id}/decision`, {
        method: "POST",
        headers: { ...forward(c), "content-type": "application/json" },
        body: JSON.stringify({ decision, ...(b.decision === "link" ? { candidateId: r.candidateId } : {}) }),
      });
      // 409: decided meanwhile (another pair of the same item, or a colleague)
      if (res.status !== 200 && res.status !== 409)
        fail(res.status === 403 ? 403 : 422, "decision refused", {
          detail: ((await res.json().catch(() => ({}))) as any).error ?? null,
        });
      results.push({ ref: r.id, status: res.status });
    }
    const personRefs = s!.refs.filter((x) => x.kind === "person_suggestion");
    await db.command(ctxOf(c, p), async (tx) => {
      let target: string | null = null;
      for (const r of personRefs) {
        const ps = (
          await tx.q(
            "update person_suggestion set resolved_at = now() where tenant_id = $1 and id = $2 and resolved_at is null returning lead_id, person_id",
            [p.tenantId, r.id],
          )
        ).rows[0];
        if (ps) target ??= ps.person_id;
      }
      // "same person" leaves ONE person in leadfair, whatever evidence the pair came from: the
      // conversation joins the other side's person as a recorded person merge (person_merge,
      // bridging = this conversation;
      // undone by re-resolution when this conversation's keys change). It stays its own conversation.
      if (b.decision === "link") {
        if (!target && s!.otherLeadId)
          target =
            (
              await tx.q("select person_id from lead where tenant_id = $1 and id = $2 and deleted_at is null", [
                p.tenantId,
                s!.otherLeadId,
              ])
            ).rows[0]?.person_id ?? null;
        const cur = (
          await tx.q("select person_id from lead where tenant_id = $1 and id = $2 and deleted_at is null for update", [
            p.tenantId,
            s!.leadId,
          ])
        ).rows[0];
        if (target && cur && cur.person_id !== target) {
          await tx.q("update lead set person_id = $3, updated_at = now() where tenant_id = $1 and id = $2", [
            p.tenantId,
            s!.leadId,
            target,
          ]);
          if (cur.person_id)
            await tx.q(
              "insert into person_merge (tenant_id, survivor, absorbed, bridging_lead) values ($1, $2, $3, $4)",
              [p.tenantId, target, cur.person_id, s!.leadId],
            );
        }
      }
      await tx.audit("review.same_person_decided", "lead", s!.leadId, {
        decision: b.decision,
        sources: s!.sources,
        joinedPerson: b.decision === "link",
      });
    });
    return c.json({ key: s!.key, decision: b.decision, items: results.length + personRefs.length });
  });
}

/** delete = lead.update AND event.update in the event (owner, admin, event manager) */
const mayDelete = (p: Parameters<typeof can>[0], eventId: string) =>
  can(p, "lead.update", { eventId }).allow && can(p, "event.update", { eventId }).allow;

/** the caller's own credentials for an in-process request (same auth, same policy) */
function forward(c: Ctx): Record<string, string> {
  const hdr: Record<string, string> = {};
  const a = c.req.header("authorization");
  const t = c.req.header("x-tenant-id");
  if (a) hdr.authorization = a;
  if (t) hdr["x-tenant-id"] = t;
  return hdr;
}

const Ids = z.array(z.uuid()).min(1).max(200);
// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/office/leads/delete */
export const ConsoleDeleteBody = z.object({ ids: Ids, crm: z.enum(["keep", "delete_written"]).default("keep") });
/** POST /api/office/review/same-person/decide */
export const SamePersonDecideBody = z.object({
  key: z.string().min(3).max(400),
  decision: z.enum(["link", "different"]),
});
