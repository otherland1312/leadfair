// @relation(REQ-F-006, REQ-F-005, REQ-F-070, REQ-F-072, REQ-NF-010, scope=file)
// Web dashboard read models and setup commands (SPEC-04):
//   leads grid (server-side filter, sort, pagination:), lead detail, live counters,
//   setup checklist (6 steps in a fixed order) with skip-CRM and the test lead, event edit, questionnaire
//   versions, event clone, member removal. Same policy gate and event scoping as every route.
import { cleanMaterialName, materialListProblems, MATERIAL_NAME_MAX, MATERIALS_MAX } from "../drafts/materials.ts";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { isTimeZone } from "../billing/entitlements.ts";
import type { Db } from "@leadfair/db";
import { Lead, Questionnaire, RatingSetting } from "@leadfair/domain";
import type { JobRunner } from "@leadfair/jobs";
import { visibleQuestions, ruleProblems } from "@leadfair/questionnaire-engine";
import { can, inEventScope, visibleEvents } from "@leadfair/policy";
import { enqueueSync } from "../jobs/pipeline.ts";
import * as repo from "../repo.ts";
import { stampServerWrite } from "../sync/server-writes.ts";
import { fail, uuidParam, type App, type RouteHelpers, type Ctx } from "../http/index.ts";
import { perPersonEnabled } from "../privacy/works-council.ts";
import { DOI_LABEL, marketingState } from "../mail/doi.ts";
import { normalizeRating } from "../rating.ts";

export interface DashboardDeps {
  db: Db;
  jobs: JobRunner;
}

/** Answers that satisfy every required question (the test lead must pass the same checks as a real one). */
export function sampleAnswers(q: Questionnaire): Record<string, string | boolean | number | string[]> {
  const out: Record<string, string | boolean | number | string[]> = {};
  for (let pass = 0; pass < 3; pass++) {
    for (const x of visibleQuestions(q, out)) {
      if (!x.required || out[x.id] !== undefined) continue;
      out[x.id] =
        x.type === "multi"
          ? [x.options?.[0] ?? "test"]
          : x.type === "single"
            ? (x.options?.[0] ?? "test")
            : x.type === "boolean"
              ? true
              : x.type === "number"
                ? 1
                : "test";
    }
  }
  return out;
}

const SORTS = {
  capturedAt: "l.captured_at",
  score: "l.score",
  name: "lower(coalesce(l.contact ->> 'lastName', ''))",
  company: "lower(coalesce(l.contact ->> 'company', ''))",
} as const;
const GENERIC_ERROR = "the CRM did not accept this lead yet; an admin can see the details";

export function registerDashboardRoutes(app: App, d: DashboardDeps, h: RouteHelpers) {
  const { db, jobs } = d;
  const { need, body, ctxOf } = h;

  // ---------- leads grid ----------
  const GridQuery = z.object({
    event: z.uuid().optional(),
    status: z.enum(["draft", "captured", "enriched", "reviewed", "synced", "discarded", "needs_review"]).optional(),
    sync: z.enum(["pending", "synced", "error", "review"]).optional(),
    source: z.enum(["card", "qr", "manual", "badge"]).optional(),
    q: z.string().max(100).trim().optional(),
    scoreMin: z.coerce.number().int().min(0).max(100).optional(),
    scoreMax: z.coerce.number().int().min(0).max(100).optional(),
    sort: z.enum(["capturedAt", "score", "name", "company"]).default("capturedAt"),
    dir: z.enum(["asc", "desc"]).default("desc"),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  });

  app.get("/api/dashboard/leads", async (c) => {
    const p = need(c, "lead.read");
    const parsed = GridQuery.safeParse(c.req.query());
    if (!parsed.success) fail(400, "invalid query", { issues: parsed.error!.issues });
    const f = parsed.data!;
    if (f.event && !inEventScope(p, f.event)) return c.json({ total: 0, items: [] });
    const own = p.kind === "user" && p.role === "booth_staff" ? p.ref : null;
    const params: unknown[] = [
      p.tenantId,
      visibleEvents(p),
      f.event ?? null,
      own,
      f.status ?? null,
      f.sync ?? null,
      f.source ?? null,
      f.q ? `%${f.q.replace(/[\\%_]/g, (m) => `\\${m}`)}%` : null,
      f.scoreMin ?? null,
      f.scoreMax ?? null,
    ];
    const where = `l.tenant_id = $1 and l.deleted_at is null and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
      and ($4::text is null or l.captured_by_principal = $4) and ($5::text is null or l.status = $5) and ($6::text is null or coalesce(s.status, 'pending') = $6)
      and ($7::text is null or l.source = $7)
      and ($8::text is null or (coalesce(l.contact ->> 'firstName', '') || ' ' || coalesce(l.contact ->> 'lastName', '')) ilike $8 or (l.contact ->> 'company') ilike $8 or (l.contact ->> 'email') ilike $8)
      and ($9::int is null or l.score >= $9) and ($10::int is null or l.score <= $10)`;
    const order = `${SORTS[f.sort]} ${f.dir} nulls last, l.id`;
    const out = await db.read(p.tenantId, async (q) => {
      const total = (
        await q.query(
          `select count(*)::int as n from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm' where ${where}`,
          params,
        )
      ).rows[0].n as number;
      const rows = (
        await q.query(
          `select l.id, l.event_id, e.name as event_name, l.contact, l.source, l.status, l.score, l.captured_at, l.captured_by, l.consent, l.review_reasons,
                  coalesce(s.status, 'pending') as sync_status, s.reason as sync_reason, s.updated_at as sync_at,
                  lead_marketing_permission(l.tenant_id, l.id) as mkt_ok, cr.doi_status, cr.withdrawn_at as mkt_withdrawn, cr.doi_confirmed_at, cr.doi_sent_at, cr.id as cr_id,
                  exists (select 1 from suppression x where x.tenant_id = l.tenant_id and x.subject_hash = cr.doi_recipient_hash) as mkt_suppressed
           from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
           left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
           left join consent_record cr on cr.tenant_id = l.tenant_id and cr.lead_id = l.id and cr.purpose = 'marketing_email'
           where ${where} order by ${order} limit ${f.limit} offset ${f.offset}`,
          params,
        )
      ).rows;
      return { total, rows, perPerson: await perPersonEnabled(q, p.tenantId) };
    });
    return c.json({
      total: out.total,
      items: out.rows.map((r) => ({
        id: r.id,
        eventId: r.event_id,
        eventName: r.event_name,
        name: [r.contact.firstName, r.contact.lastName].filter(Boolean).join(" "),
        company: r.contact.company ?? null,
        email: r.contact.email ?? null,
        source: r.source,
        status: r.status,
        score: r.score,
        capturedAt: new Date(r.captured_at).toISOString(),
        // M5: no capturer in lists while per-person statistics are off (the lead detail keeps it)
        capturedBy: out.perPerson ? r.captured_by : null,
        // M1 / F-09: the derived permission and the state in words, never the raw booth flag
        consent: r.mkt_ok === true,
        marketing: r.cr_id
          ? {
              state: marketingState(
                { doi_status: r.doi_status, withdrawn_at: r.mkt_withdrawn, doi_confirmed_at: r.doi_confirmed_at },
                r.mkt_suppressed,
              ),
              since: r.doi_confirmed_at ?? r.mkt_withdrawn ?? r.doi_sent_at ?? null,
            }
          : { state: "none", since: null },
        reviewReasons: r.review_reasons,
        sync: {
          status: r.sync_status,
          reason:
            r.sync_status === "error" && !can(p, "sync.read", { eventId: r.event_id }).allow
              ? GENERIC_ERROR
              : r.sync_reason,
          at: r.sync_at,
        },
      })),
    });
  });

  // ---------- lead detail ----------
  app.get("/api/leads/:id", async (c) => {
    const p = need(c, "lead.read");
    const id = uuidParam(c, "id");
    const out = await db.read(p.tenantId, async (q) => {
      const row = await repo.getLead(q, p.tenantId, id);
      if (!row || !can(p, "lead.read", { eventId: row.eventId }).allow) return null;
      if (p.kind === "user" && p.role === "booth_staff" && row.capturedByPrincipal !== p.ref) return null;
      const ev = (await repo.getEvent(q, p.tenantId, row.eventId))!;
      const meta = (
        await q.query("select score, score_version, conflicts from lead where tenant_id = $1 and id = $2", [
          p.tenantId,
          id,
        ])
      ).rows[0];
      const sync = await repo.getSync(q, p.tenantId, id);
      // why a pending lead waits (no CRM yet, no pass, mapping draft): not secret, shown to every reader
      const waiting =
        sync.status === "pending"
          ? ((
              await q.query("select reason from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
                p.tenantId,
                id,
              ])
            ).rows[0]?.reason ?? null)
          : null;
      // @relation(US-235-AC4, scope=range_start)
      // The DOI state in words ("waiting for address" for a badge lead without e-mail)
      const consents = (
        await q.query(
          "select purpose, legal_basis, notice_version, text_version_id, language, method, recorded_by, has_signature, given_at, withdrawn_at, doi_status, doi_block, doi_sent_at, doi_confirmed_at, doi_declined_at, exists (select 1 from suppression x where x.tenant_id = consent_record.tenant_id and x.subject_hash = consent_record.doi_recipient_hash) as suppressed from consent_record where tenant_id = $1 and lead_id = $2 order by purpose",
          [p.tenantId, id],
        )
      ).rows.map((r) =>
        r.purpose === "marketing_email"
          ? {
              ...r,
              doi_label: DOI_LABEL[r.doi_status as keyof typeof DOI_LABEL],
              state: marketingState(r, r.suppressed),
            }
          : r,
      );
      // @relation(US-235-AC4, scope=range_end)
      // F-09: follow-ups only; the confirmation e-mails are listed apart
      const followUps = (
        await q.query(
          "select id, variant, language, subject, status, created_at, sent_at from email_message where tenant_id = $1 and lead_id = $2 and kind = 'followup' order by created_at desc",
          [p.tenantId, id],
        )
      ).rows;
      const visitorMails = (
        await q.query(
          "select id, kind, language, status, created_at, sent_at from email_message where tenant_id = $1 and lead_id = $2 and kind <> 'followup' order by created_at desc",
          [p.tenantId, id],
        )
      ).rows;
      const reviews = (
        await q.query(
          "select id, type, status, created_at from review_item where tenant_id = $1 and subject_id = $2 order by created_at desc",
          [p.tenantId, id],
        )
      ).rows;
      const log = await repo.attempts(q, p.tenantId, id);
      const extraction = await repo.extractionRuns(q, p.tenantId, id);
      // @relation(US-232-AC1, scope=range_start)
      // Contract 1.2: yes / no (refused, withdrawn, declined) / no_answer / not_asked
      const emailConsent =
        (await q.query("select lead_email_consent($1, $2) as v", [p.tenantId, id])).rows[0]?.v ?? "not_asked";
      // @relation(US-232-AC1, scope=range_end)
      return {
        row,
        ev,
        meta,
        sync: waiting ? { ...sync, waiting } : sync,
        consents,
        emailConsent,
        followUps,
        visitorMails,
        reviews,
        log,
        extraction,
        marketingPermission: Boolean(
          (await q.query("select lead_marketing_permission($1, $2) as ok", [p.tenantId, id])).rows[0]?.ok,
        ),
      };
    });
    if (!out) fail(404, "not found");
    const {
      row,
      ev,
      meta,
      sync,
      consents,
      emailConsent,
      followUps,
      visitorMails,
      reviews,
      log,
      extraction,
      marketingPermission,
    } = out!;
    const canSeeErrors = can(p, "sync.read", { eventId: row.eventId }).allow;
    return c.json({
      id: row.lead.id,
      event: { id: ev.id, name: ev.name },
      lead: {
        ...row.lead,
        cardImage: row.lead.cardImage ? "(pending extraction)" : undefined,
        consent: row.lead.consent
          ? { ...row.lead.consent, signature: row.lead.consent.signature ? "(signature stored)" : undefined }
          : undefined,
      },
      status: row.status,
      reviewReasons: row.reviewReasons,
      score: meta?.score ?? null,
      conflicts: meta?.conflicts ?? 0,
      questions: visibleQuestions(ev.questionnaire, row.lead.answers).map((q) => ({
        id: q.id,
        label: q.label,
        type: q.type,
      })),
      sync: sync.status === "error" && !canSeeErrors ? { ...sync, reason: GENERIC_ERROR } : sync,
      log: canSeeErrors ? log : [],
      extraction,
      consents,
      emailConsent,
      marketingPermission,
      visitorMails,
      followUps,
      reviews,
      traceId: row.traceId,
    });
  });

  // @relation(REQ-F-072, US-351, US-356, scope=range_start)
  // ---------- live counters (MVP: per event, source; synced vs error) ----------
  // debrief counters (today by contact type and rating, A-leads, promises open, unassigned, in
  // the CRM), computed per request (a synced conversation counts at once). per-person rows only
  // when the workspace switched them on (privacy/works-council.ts); otherwise byUser is null.
  // rating / contact_type / owner_user_id are columns of migration 0700, read through to_jsonb so this works
  // before and after that migration.
  app.get("/api/dashboard/analytics", async (c) => {
    const p = need(c, "analytics.read");
    const eventId = c.req.query("event");
    if (eventId && (!repo.isUuid(eventId) || !inEventScope(p, eventId))) fail(404, "not found");
    if (eventId && !(await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, eventId)))) fail(404, "not found");
    const params = [p.tenantId, visibleEvents(p), eventId ?? null];
    const scope =
      "l.tenant_id = $1 and l.deleted_at is null and l.completed_at is not null and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)";
    const out = await db.read(p.tenantId, async (q) => {
      const one = async (sql: string) => (await q.query(sql, params)).rows;
      const [totals] =
        await one(`select count(*)::int as total, count(*) filter (where l.completed_at > now() - interval '1 hour')::int as last_hour,
          count(*) filter (where l.completed_at >= date_trunc('day', now()))::int as today, count(*) filter (where l.score >= 70)::int as hot
        from lead l where ${scope}`);
      const bySync = await one(
        `select coalesce(s.status, 'pending') as k, count(*)::int as n from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm' where ${scope} group by 1`,
      );
      const perPerson = await perPersonEnabled(q, p.tenantId);
      // F-10: per person = per signed-in member (captured_by_principal), with the member's e-mail;
      // captures with a device key are one "shared device" row per key
      const byUser = perPerson
        ? await one(`select case when l.captured_by_principal like 'user:%' then coalesce(u.email, 'member') else 'device:' || coalesce(k.name, l.captured_by) end as k, count(*)::int as n
            from lead l
            left join app_user u on l.captured_by_principal = 'user:' || u.id::text
            left join api_key k on k.tenant_id = l.tenant_id and l.captured_by_principal = 'apikey:' || k.id::text
            where ${scope} group by 1 order by 2 desc limit 50`)
        : null;
      const [debrief] = await one(`select
          -- the top level of each event's scale
          count(*) filter (where lc_rating_index(e.rating, l.rating) = 0)::int as a_leads,
          count(*) filter (where to_jsonb(l) ->> 'owner_user_id' is null)::int as unassigned,
          count(*) filter (where s.status = 'synced')::int as in_crm,
          -- the management report's definition: open confirmed promises (lead_task, done_at null) of the
          -- conversations that count (not erased, not discarded); no longer the consent-without-follow-up proxy
          coalesce(sum((select count(*) from lead_task t where t.tenant_id = l.tenant_id and t.lead_id = l.id and t.done_at is null)) filter (where l.erased_at is null and l.status <> 'discarded'), 0)::int as promises_open
        from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
        left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
        where ${scope}`);
      const todayBy = (col: string) =>
        one(
          `select coalesce(to_jsonb(l) ->> '${col}', 'none') as k, count(*)::int as n from lead l where ${scope} and l.completed_at >= date_trunc('day', now()) group by 1 order by 2 desc`,
        );
      const todayByType = await todayBy("contact_type");
      // by level of the event's scale (key + labels; "none" = unrated or switched off)
      const todayByRating =
        await one(`select coalesce(lc_rating_level(e.rating, l.rating) ->> 'key', 'none') as k, min(lc_rating_level(e.rating, l.rating) ->> 'label_en') as en,
          min(lc_rating_level(e.rating, l.rating) ->> 'label_de') as de, min(lc_rating_index(e.rating, l.rating)) as i, count(*)::int as n
        from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id where ${scope} and l.completed_at >= date_trunc('day', now()) group by 1 order by 4 nulls last, 5 desc`);
      // F-15: DOI at a glance on the debrief (detail: Privacy > Confirmation e-mail)
      const [doi] =
        await one(`select count(*) filter (where cr.doi_status = 'confirmed' and cr.withdrawn_at is null)::int as confirmed, count(*) filter (where cr.doi_status <> 'not_required')::int as total
        from lead l join consent_record cr on cr.tenant_id = l.tenant_id and cr.lead_id = l.id and cr.purpose = 'marketing_email' where ${scope}`);
      const bySource = await one(
        `select l.source as k, count(*)::int as n from lead l where ${scope} group by 1 order by 2 desc`,
      );
      const byEvent = await one(
        `select l.event_id as id, e.name as k, count(*)::int as n from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id where ${scope} group by 1, 2 order by 3 desc`,
      );
      const byHour = await one(
        `select to_char(date_trunc('hour', l.completed_at), 'YYYY-MM-DD"T"HH24:00:00"Z"') as k, count(*)::int as n from lead l where ${scope} and l.completed_at > now() - interval '24 hours' group by 1 order by 1`,
      );
      return { totals, bySync, byUser, bySource, byEvent, byHour, perPerson, debrief, todayByType, todayByRating, doi };
    });
    const map = (rows: { k: string; n: number }[]) => rows.map((r) => ({ key: r.k, count: r.n }));
    return c.json({
      at: new Date().toISOString(),
      total: out.totals.total,
      lastHour: out.totals.last_hour,
      today: out.totals.today,
      hot: out.totals.hot,
      sync: Object.fromEntries(
        ["synced", "pending", "review", "error"].map((k) => [k, out.bySync.find((r) => r.k === k)?.n ?? 0]),
      ),
      perPerson: out.perPerson,
      byUser: out.byUser ? map(out.byUser) : null,
      aLeads: out.debrief.a_leads,
      promisesOpen: out.debrief.promises_open,
      unassigned: out.debrief.unassigned,
      inCrm: out.debrief.in_crm,
      todayByType: map(out.todayByType),
      todayByRating: out.todayByRating.map((r: any) => ({
        key: r.k,
        count: r.n,
        ...(r.en ? { label: { en: r.en, de: r.de } } : {}),
      })),
      doi: { confirmed: out.doi.confirmed, total: out.doi.total },
      bySource: map(out.bySource),
      byEvent: out.byEvent.map((r) => ({ eventId: r.id, key: r.k, count: r.n })),
      byHour: map(out.byHour),
    });
  });
  // @relation(REQ-F-072, US-351, US-356, scope=range_end)

  // @relation(REQ-F-006, scope=range_start)
  // ---------- setup checklist ----------
  async function managedEvent(c: Ctx, param = "id") {
    const p = need(c, "event.update");
    const id = uuidParam(c, param);
    if (!inEventScope(p, id)) fail(404, "not found");
    const ev = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!ev) fail(404, "not found");
    return { p, ev: ev! };
  }
  // @relation(REQ-F-006, scope=range_end)

  app.get("/api/events/:id/setup", async (c) => {
    const { p, ev } = await managedEvent(c);
    // the checklist clock starts when the wizard is first opened for the event
    await db.command(ctxOf(c, p), (tx) =>
      tx.q("insert into setup_state (tenant_id, event_id) values ($1, $2) on conflict do nothing", [p.tenantId, ev.id]),
    );
    const s = await db.read(p.tenantId, async (q) => {
      const st = (
        await q.query("select * from setup_state where tenant_id = $1 and event_id = $2", [p.tenantId, ev.id])
      ).rows[0];
      const extra = (
        await q.query("select venue, booth, languages from event where tenant_id = $1 and id = $2", [p.tenantId, ev.id])
      ).rows[0];
      const integ = (
        await q.query(
          "select id, kind, name, account_id from integration where tenant_id = $1 and status = 'active' limit 1",
          [p.tenantId],
        )
      ).rows[0];
      const mapping = integ
        ? (
            await q.query(
              "select version from crm_mapping where tenant_id = $1 and integration_id = $2 and status = 'active'",
              [p.tenantId, integ.id],
            )
          ).rows[0]
        : null;
      const staff = (
        await q.query(
          "select count(*)::int as n from membership where tenant_id = $1 and user_id::text <> $2 and role in ('event_manager', 'booth_staff', 'reviewer') and (event_scopes is null or $3 = any(event_scopes))",
          [p.tenantId, p.actor.id, ev.id],
        )
      ).rows[0].n as number;
      const test = st?.test_lead_id
        ? (
            await q.query(
              "select l.id, coalesce(s.status, 'pending') as sync, s.crm_id, s.reason from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm' where l.tenant_id = $1 and l.id = $2",
              [p.tenantId, st.test_lead_id],
            )
          ).rows[0]
        : null;
      return { st, extra, integ, mapping, staff, test };
    });
    const crmDone = Boolean(s.integ);
    const skipped = !crmDone && Boolean(s.st?.crm_skipped);
    const testDone = Boolean(s.test) && (s.test.sync === "synced" || (skipped && !s.integ));
    const steps = [
      {
        key: "event",
        done: Boolean(ev.name && ev.startsOn && ev.endsOn),
        summary: {
          name: ev.name,
          startsOn: ev.startsOn,
          endsOn: ev.endsOn,
          venue: s.extra?.venue ?? null,
          booth: s.extra?.booth ?? null,
          languages: s.extra?.languages ?? [],
        },
      },
      {
        key: "questionnaire",
        done: ev.questionnaire.questions.length > 0,
        summary: {
          questions: ev.questionnaire.questions.length,
          required: ev.questionnaire.questions.filter((q) => q.required).length,
        },
      },
      {
        key: "crm",
        done: crmDone || skipped,
        skipped,
        summary: s.integ ? { kind: s.integ.kind, name: s.integ.name, integrationId: s.integ.id } : null,
      },
      {
        key: "mapping",
        done: Boolean(s.mapping) || skipped,
        skipped,
        summary: s.mapping ? { version: s.mapping.version } : null,
      },
      { key: "staff", done: s.staff > 0, summary: { members: s.staff } },
      {
        key: "test_lead",
        done: testDone,
        summary: s.test
          ? { leadId: s.test.id, sync: s.test.sync, reason: s.test.sync === "synced" ? null : s.test.reason }
          : null,
      },
    ];
    const done = steps.filter((x) => x.done).length;
    let completedAt = s.st?.completed_at ?? null;
    if (done === steps.length && !completedAt) {
      completedAt = await db.command(ctxOf(c, p), async (tx) => {
        const r = await tx.q(
          "update setup_state set completed_at = now(), updated_at = now() where tenant_id = $1 and event_id = $2 and completed_at is null returning completed_at, started_at",
          [p.tenantId, ev.id],
        );
        if (r.rows[0])
          await tx.audit("setup.completed", "event", ev.id, {
            minutes: Math.round((Date.parse(r.rows[0].completed_at) - Date.parse(r.rows[0].started_at)) / 60000),
          });
        return r.rows[0]?.completed_at ?? new Date().toISOString();
      });
    }
    return c.json({
      eventId: ev.id,
      steps,
      done,
      total: steps.length,
      startedAt: s.st?.started_at ?? null,
      completedAt,
    });
  });

  app.post("/api/events/:id/setup/skip-crm", async (c) => {
    const { p, ev } = await managedEvent(c);
    const b = await body(c, SetupSkipCrmBody);
    await db.command(ctxOf(c, p), async (tx) => {
      await tx.q(
        "insert into setup_state (tenant_id, event_id, crm_skipped) values ($1, $2, $3) on conflict (tenant_id, event_id) do update set crm_skipped = excluded.crm_skipped, updated_at = now()",
        [p.tenantId, ev.id, b.skipped],
      );
      await tx.audit("setup.crm_skipped", "event", ev.id, { skipped: b.skipped });
    });
    return c.json({ skipped: b.skipped });
  });

  // Step 6: one real lead through the normal write path (then the CRM push, or storage only without a CRM).
  app.post("/api/events/:id/setup/test-lead", async (c) => {
    const { p, ev } = await managedEvent(c);
    if (!can(p, "lead.capture", { eventId: ev.id }).allow) fail(403, "forbidden", { action: "lead.capture" });
    const now = new Date().toISOString();
    const lead = Lead.parse({
      id: randomUUID(),
      eventId: ev.id,
      source: "manual",
      contact: {
        firstName: "leadfair",
        lastName: "Test lead",
        company: "leadfair test",
        email: `test-lead+${randomUUID().slice(0, 8)}@example.org`,
      },
      answers: sampleAnswers(ev.questionnaire),
      // @relation(REQ-F-006, scope=range_start)
      notes: "Test lead from the setup wizard (step 6). You can delete it in the CRM.",
      // @relation(REQ-F-006, scope=range_end)
      capturedBy: p.label.slice(0, 200),
      capturedAt: now,
      completedAt: now,
    });
    const id = await db.command(ctxOf(c, p), async (tx) => {
      await repo.writeLead(tx, lead, {
        status: "captured",
        traceId: c.get("traceId") ?? randomUUID(),
        contentHash: "setup-test-lead",
        principalRef: p.ref,
      });
      await stampServerWrite(tx, lead, undefined, ev);
      await repo.setSync(tx, lead.id, { status: "pending" });
      await tx.q(
        "insert into setup_state (tenant_id, event_id, test_lead_id) values ($1, $2, $3) on conflict (tenant_id, event_id) do update set test_lead_id = excluded.test_lead_id, updated_at = now()",
        [p.tenantId, ev.id, lead.id],
      );
      await tx.audit("lead.captured", "lead", lead.id, {
        eventId: ev.id,
        source: "manual",
        completed: true,
        setupTest: true,
      });
      await enqueueSync(jobs, tx, lead, c.get("traceId") ?? randomUUID());
      return lead.id;
    });
    return c.json({ leadId: id }, 201);
  });

  // @relation(REQ-F-005, scope=range_start)
  // ---------- event edit, questionnaire versions, clone ----------
  app.patch("/api/events/:id", async (c) => {
    const { p, ev } = await managedEvent(c);
    const b = await body(c, EventPatchBody);
    const { override, ...fields } = b;
    // only an owner/admin (with MFA) may override the lock
    if (override) need(c, "billing.manage");
    // every material name passes the rule (price word allowed; no amount, %, number, offer word, link)
    if (fields.materials) {
      const problems = materialListProblems(fields.materials);
      if (problems.length)
        fail(422, "material_names", {
          message:
            "These material names cannot be used in follow-up mails without double opt-in: no amounts, %, numbers, offer or invitation words, links.",
          problems,
        });
    }
    await db.command(ctxOf(c, p), async (tx) => {
      const cur = (
        await tx.q(
          "select name, starts_on::text as s, ends_on::text as e, time_zone from event where tenant_id = $1 and id = $2 for update",
          [p.tenantId, ev.id],
        )
      ).rows[0];
      const s = fields.startsOn !== undefined ? fields.startsOn : cur.s;
      const e = fields.endsOn !== undefined ? fields.endsOn : cur.e;
      if (s && e && s > e) fail(400, "endsOn must not be before startsOn");
      // once a pass is bought (or being bought) the event's identity and dates are locked;
      // a pass never covers other days than the ones paid for, whatever the event says later
      const now: Record<string, unknown> = { name: cur.name, startsOn: cur.s, endsOn: cur.e, timeZone: cur.time_zone };
      const changedLocked = (["name", "startsOn", "endsOn", "timeZone"] as const).filter(
        (k) => fields[k] !== undefined && fields[k] !== now[k],
      );
      if (changedLocked.length) {
        const bought = (
          await tx.q(
            "select id from licence where tenant_id = $1 and event_id = $2 and kind = 'event_pass' and status in ('pending', 'active', 'past_due', 'expired', 'disputed') limit 1",
            [p.tenantId, ev.id],
          )
        ).rows[0];
        if (bought && !override)
          fail(409, "event_locked", {
            message:
              "a pass was bought for this event: its name, dates and time zone are locked. Ask support (an owner or admin) to change them with a reason.",
            fields: changedLocked,
            licenceId: bought.id,
          });
        if (bought && override)
          await tx.audit("event.locked_fields_overridden", "event", ev.id, {
            reason: override.reason,
            fields: changedLocked,
            before: now,
            licenceId: bought.id,
          });
      }
      const sets: string[] = [];
      const vals: unknown[] = [p.tenantId, ev.id];
      const col = {
        name: "name",
        startsOn: "starts_on",
        endsOn: "ends_on",
        venue: "venue",
        booth: "booth",
        languages: "languages",
        timeZone: "time_zone",
        rating: "rating",
        materials: "materials",
      } as const;
      for (const [k, v] of Object.entries(fields)) {
        // the stored rating setting always carries its levels (a preset's are filled in here)
        vals.push(
          k === "rating"
            ? JSON.stringify(normalizeRating(v as RatingSetting))
            : k === "materials"
              ? JSON.stringify((v as string[]).map(cleanMaterialName))
              : v,
        );
        sets.push(
          `${col[k as keyof typeof col]} = $${vals.length}${k === "rating" || k === "materials" ? "::jsonb" : ""}`,
        );
      }
      if (!sets.length) return;
      await tx.q(
        `update event set ${sets.join(", ")}, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2`,
        vals,
      );
      await tx.q("insert into setup_state (tenant_id, event_id) values ($1, $2) on conflict do nothing", [
        p.tenantId,
        ev.id,
      ]);
      await tx.audit("event.updated", "event", ev.id, {
        fields: Object.keys(fields).sort(),
        ...(fields.materials ? { materials: fields.materials.length } : {}),
        ...(fields.rating
          ? {
              rating: {
                enabled: fields.rating.enabled,
                scale: fields.rating.scale,
                levels: normalizeRating(fields.rating).levels.length,
              },
            }
          : {}),
      });
    });
    return c.json(await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, ev.id)));
  });
  // @relation(REQ-F-005, scope=range_end)

  app.put("/api/events/:id/questionnaire", async (c) => {
    const { p, ev } = await managedEvent(c);
    const b = await body(c, QuestionnairePutBody);
    const qn = b.questionnaire;
    const ids = qn.questions.map((q) => q.id);
    if (new Set(ids).size !== ids.length) fail(422, "question ids must be unique");
    if (ids.some((x) => !/^[A-Za-z0-9_-]{1,64}$/.test(x))) fail(422, "question ids: letters, digits, _ and - (max 64)");
    for (const q of qn.questions)
      if ((q.type === "single" || q.type === "multi") && !q.options?.length)
        fail(422, `question ${q.id} needs options`);
    try {
      visibleQuestions(qn, {});
    } catch {
      fail(422, "conditions form a cycle");
    }
    // the same rule check as the console builder (forward references, stale choices, wrong kind)
    const ruleIssues = ruleProblems(qn);
    if (ruleIssues.length) fail(422, "rule_problems", { problems: ruleIssues });
    const out = await db.command(ctxOf(c, p), async (tx) => {
      const cur = (
        await tx.q(
          "select qv.questionnaire_id, (select max(version) from questionnaire_version v where v.tenant_id = qv.tenant_id and v.questionnaire_id = qv.questionnaire_id) as max from event e join questionnaire_version qv on qv.tenant_id = e.tenant_id and qv.id = e.questionnaire_version_id where e.tenant_id = $1 and e.id = $2 for update of e",
          [p.tenantId, ev.id],
        )
      ).rows[0];
      const v = (
        await tx.q(
          "insert into questionnaire_version (tenant_id, questionnaire_id, version, def, locked) values ($1, $2, $3, $4, true) returning id",
          [p.tenantId, cur.questionnaire_id, Number(cur.max) + 1, qn],
        )
      ).rows[0];
      await tx.q(
        "update event set questionnaire_version_id = $3, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
        [p.tenantId, ev.id, v.id],
      );
      await tx.q("insert into setup_state (tenant_id, event_id) values ($1, $2) on conflict do nothing", [
        p.tenantId,
        ev.id,
      ]);
      await tx.audit("questionnaire.versioned", "event", ev.id, {
        questionnaireVersionId: v.id,
        version: Number(cur.max) + 1,
        questions: qn.questions.length,
      });
      return { questionnaireVersionId: v.id as string, version: Number(cur.max) + 1 };
    });
    return c.json(out);
  });

  app.post("/api/events/:id/clone", async (c) => {
    const p = need(c, "event.create");
    const id = uuidParam(c, "id");
    if (!can(p, "event.read", { eventId: id }).allow) fail(404, "not found");
    const b = await body(c, EventCloneBody);
    const src = await db.read(p.tenantId, (q) => repo.getEvent(q, p.tenantId, id));
    if (!src) fail(404, "not found");
    const out = await db
      .command(ctxOf(c, p), async (tx) => {
        const ev = await repo.createEvent(tx, {
          slug: b.slug,
          name: b.name,
          ...(b.startsOn ? { startsOn: b.startsOn } : {}),
          ...(b.endsOn ? { endsOn: b.endsOn } : {}),
          questionnaire: src!.questionnaire,
        });
        // @relation(US-111-AC1, scope=range_start)
        // the clone keeps the rating setting (same questionnaire and capture settings)
        await tx.q(
          "update event e set venue = s.venue, booth = s.booth, languages = s.languages, rating = s.rating, materials = s.materials from event s where e.tenant_id = $1 and e.id = $2 and s.tenant_id = $1 and s.id = $3",
          [p.tenantId, ev.id, id],
        );
        // @relation(US-111-AC1, scope=range_end)
        if (b.copy.badge) {
          await tx.q(
            "insert into badge_provider_config (tenant_id, event_id, config, updated_by) select tenant_id, $2, config, $4 from badge_provider_config where tenant_id = $1 and event_id = $3",
            [p.tenantId, ev.id, id, p.ref],
          );
          // @relation(US-111-AC1, scope=range_start)
          // The badge source (kind, camera default) is a badge setting too;
          // the decoded sample stays with the source event
          await tx.q(
            "insert into badge_source (tenant_id, event_id, kind, camera_default, decided_by) select tenant_id, $2, kind, camera_default, $4 from badge_source where tenant_id = $1 and event_id = $3",
            [p.tenantId, ev.id, id, p.ref.slice(0, 200)],
          );
          // @relation(US-111-AC1, scope=range_end)
        }
        if (b.copy.followUp)
          await tx.q(
            "insert into email_template (tenant_id, event_id, doc, version, updated_by) select tenant_id, $2, doc, 1, $4 from email_template where tenant_id = $1 and event_id = $3",
            [p.tenantId, ev.id, id, p.ref],
          );
        // staff: event-scoped members of the source event get the new event too (only if the caller may manage members)
        let staff = 0;
        if (b.copy.staff && can(p, "member.manage").allow) {
          staff =
            (
              await tx.q(
                "update membership set event_scopes = array_append(event_scopes, $2::uuid), updated_at = now() where tenant_id = $1 and event_scopes is not null and $3::uuid = any(event_scopes) and role <> 'owner'",
                [p.tenantId, ev.id, id],
              )
            ).rowCount ?? 0;
        }
        await tx.audit("event.cloned", "event", ev.id, { from: id, copy: b.copy, staff });
        return { ...ev, staffCopied: staff };
      })
      .catch((e) =>
        String(e.message).includes("event_tenant_id_slug_key") ? fail(409, "slug already used") : Promise.reject(e),
      );
    return c.json(out, 201);
  });

  // ---------- team: remove a member (role changes: POST /api/members) ----------
  app.delete("/api/members/:userId", async (c) => {
    const p = need(c, "member.manage");
    const userId = uuidParam(c, "userId");
    if (p.actor.id === userId) fail(409, "you cannot remove yourself");
    const n = await db.command(ctxOf(c, p), async (tx) => {
      const m = (
        await tx.q("select role from membership where tenant_id = $1 and user_id = $2 for update", [p.tenantId, userId])
      ).rows[0];
      if (!m) return 0;
      if (m.role === "owner") {
        need(c, "member.manage_owner");
        const owners = (
          await tx.q("select count(*)::int as n from membership where tenant_id = $1 and role = 'owner'", [p.tenantId])
        ).rows[0].n;
        if (owners <= 1) fail(409, "the last owner cannot be removed");
      }
      await tx.q("delete from seat_assignment where tenant_id = $1 and user_id = $2", [p.tenantId, userId]);
      // @relation(US-125, scope=range_start)
      // The member's profile photo goes with the membership (explicit; the FK cascade is the backstop)
      const photo = await tx.q("delete from member_photo where tenant_id = $1 and user_id = $2", [p.tenantId, userId]);
      // @relation(US-125, scope=range_end)
      await tx.q("delete from membership where tenant_id = $1 and user_id = $2", [p.tenantId, userId]);
      await tx.audit("member.removed", "membership", userId, { role: m.role, photoRemoved: (photo.rowCount ?? 0) > 0 });
      return 1;
    });
    if (!n) fail(404, "not found");
    return c.json({ userId, removed: true });
  });
}

// Request bodies, named so the public API (/v1) validates and documents the same schema
/** POST /api/events/:id/setup/skip-crm */
export const SetupSkipCrmBody = z.object({ skipped: z.boolean() }).strict();
/** PATCH /api/events/:id */
export const EventPatchBody = z
  .object({
    name: z.string().max(200).trim().min(1),
    startsOn: z.iso.date().nullable(),
    endsOn: z.iso.date().nullable(),
    venue: z.string().max(200).trim().nullable(),
    booth: z.string().max(100).trim().nullable(),
    languages: z
      .array(z.enum(["en", "de"]))
      .min(1)
      .max(2),
    timeZone: z.string().max(64).refine(isTimeZone, "an IANA time zone, e.g. Europe/Berlin"),
    // @relation(US-219, scope=range_start)
    /** The manual rating on/off and its scale (preset hot_warm_cold / abc, or 2-5 custom levels
     *  best -> worst) */
    rating: RatingSetting,
    // @relation(US-219, scope=range_end)
    /** material names a follow-up mail without double opt-in may name when the visitor asked for them
     *  (replaces the list) */
    materials: z.array(z.string().max(MATERIAL_NAME_MAX)).max(MATERIALS_MAX),
    /** support/admin change of fields a bought pass locked, with a reason (audited) */
    override: z.object({ reason: z.string().max(500).trim().min(10) }).strict(),
  })
  .partial()
  .strict()
  .refine((x) => !(x.startsOn && x.endsOn) || x.startsOn <= x.endsOn, "endsOn must not be before startsOn");
/** PUT /api/events/:id/questionnaire */
export const QuestionnairePutBody = z.object({ questionnaire: Questionnaire }).strict();
/** POST /api/events/:id/clone */
export const EventCloneBody = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    name: z.string().max(200).trim().min(1),
    startsOn: z.iso.date().optional(),
    endsOn: z.iso.date().optional(),
    copy: z
      .object({
        badge: z.boolean().default(true),
        staff: z.boolean().default(true),
        followUp: z.boolean().default(true),
      })
      .strict()
      .default({ badge: true, staff: true, followUp: true }),
  })
  .strict();
