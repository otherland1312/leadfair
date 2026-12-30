// Postgres repositories (SPEC-06). Every function takes a tenant-scoped Queryable/Tx from
// Db.read / Db.command; RLS makes a missing tenant filter fail closed, and queries still
// filter by tenant_id explicitly so plans use the (tenant_id, ...) indexes.
import type { Queryable, Tx } from "@leadfair/db";
import { EventConfig, Lead, Questionnaire, type SyncState } from "@leadfair/domain";
import { createHmac } from "node:crypto";
import type { ExtractionResult } from "@leadfair/extraction";
import { ratingConfigOf, type RatingConfig } from "@leadfair/design-tokens/vocab";
import { isUuid } from "./http/index.ts";

// ---------- events ----------
export interface EventRow {
  id: string;
  slug: string;
  name: string;
  startsOn: string | null;
  endsOn: string | null;
  questionnaire: Questionnaire;
  questionnaireVersionId: string;
  /** the event's rating setting (absent in hand-built rows = the default: on, Hot / Warm / Cold) */
  rating?: RatingConfig;
  /** the event's material list (names a follow-up mail without DOI may name when requested) */
  materials?: string[];
}

const eventSelect = `select e.id, e.slug, e.name, e.starts_on::text as starts_on, e.ends_on::text as ends_on,
  e.questionnaire_version_id, qv.def, e.rating, e.materials from event e
  join questionnaire_version qv on qv.tenant_id = e.tenant_id and qv.id = e.questionnaire_version_id`;
const toEvent = (r: any): EventRow => ({
  id: r.id,
  slug: r.slug,
  name: r.name,
  startsOn: r.starts_on,
  endsOn: r.ends_on,
  questionnaire: Questionnaire.parse(r.def),
  questionnaireVersionId: r.questionnaire_version_id,
  rating: ratingConfigOf(r.rating),
  materials: Array.isArray(r.materials) ? r.materials.map(String) : [],
});

export async function listEvents(
  q: Queryable,
  tenantId: string,
  visible: readonly string[] | null,
): Promise<EventRow[]> {
  const r = await q.query(
    `${eventSelect} where e.tenant_id = $1 and e.deleted_at is null and ($2::uuid[] is null or e.id = any($2)) order by e.starts_on nulls last, e.name`,
    [tenantId, visible],
  );
  return r.rows.map(toEvent);
}

export async function getEvent(q: Queryable, tenantId: string, id: string): Promise<EventRow | null> {
  if (!isUuid(id)) return null;
  const r = await q.query(`${eventSelect} where e.tenant_id = $1 and e.id = $2 and e.deleted_at is null`, [
    tenantId,
    id,
  ]);
  return r.rows[0] ? toEvent(r.rows[0]) : null;
}

export const eventConfig = (e: EventRow): EventConfig => ({ id: e.id, name: e.name, questionnaire: e.questionnaire });

export async function createEvent(
  tx: Tx,
  input: { slug: string; name: string; startsOn?: string; endsOn?: string; questionnaire: Questionnaire },
): Promise<EventRow> {
  const t = tx.ctx.tenantId;
  const qn = (
    await tx.q("insert into questionnaire (tenant_id, name) values ($1, $2) returning id", [
      t,
      input.questionnaire.title,
    ])
  ).rows[0];
  const qv = (
    await tx.q(
      "insert into questionnaire_version (tenant_id, questionnaire_id, version, def, locked) values ($1, $2, 1, $3, true) returning id",
      [t, qn.id, input.questionnaire],
    )
  ).rows[0];
  const ev = (
    await tx.q(
      "insert into event (tenant_id, slug, name, starts_on, ends_on, questionnaire_version_id) values ($1, $2, $3, $4, $5, $6) returning id",
      [t, input.slug, input.name, input.startsOn ?? null, input.endsOn ?? null, qv.id],
    )
  ).rows[0];
  await tx.audit("event.created", "event", ev.id, {
    slug: input.slug,
    questionnaireVersionId: qv.id,
    questions: input.questionnaire.questions.length,
  });
  await tx.outbox("event.created", ev.id, { eventId: ev.id });
  return (await getEvent(tx.client, t, ev.id))!;
}

// ---------- leads ----------
export interface LeadRow {
  lead: Lead;
  eventId: string;
  status: string;
  traceId: string;
  contentHash: string;
  capturedByPrincipal: string;
  // @relation(REQ-NF-004, scope=range_start)
  /** server receive time of the first PUT (queue latency of the backfill) */
  receivedAt?: string;
  // @relation(REQ-NF-004, scope=range_end)
  extractionAttempts?: number;
  /** row version (bumped by every content write; the version check after a CRM push) */
  version?: number;
  reviewReasons?: string[];
}

export function toLead(r: any): LeadRow {
  const lead: Lead = {
    id: r.id,
    eventId: r.event_id,
    source: r.source,
    contact: r.contact ?? {},
    answers: r.answers ?? {},
    capturedBy: r.captured_by,
    capturedAt: new Date(r.captured_at).toISOString(),
    ...(r.consent ? { consent: r.consent } : {}),
    ...(r.notes != null ? { notes: r.notes } : {}),
    ...(r.completed_at ? { completedAt: new Date(r.completed_at).toISOString() } : {}),
    ...(r.card_image ? { cardImage: r.card_image } : {}),
    ...(r.ocr_text ? { ocrText: r.ocr_text } : {}),
    ...(r.locale ? { locale: r.locale } : {}),
    ...(r.raw_qr ? { rawQr: r.raw_qr } : {}),
    ...(r.score_override ? { scoreOverride: r.score_override } : {}),
  };
  return {
    lead,
    eventId: r.event_id,
    status: r.status,
    traceId: r.trace_id,
    contentHash: r.content_hash,
    capturedByPrincipal: r.captured_by_principal,
    ...(r.created_at ? { receivedAt: new Date(r.created_at).toISOString() } : {}),
    extractionAttempts: r.extraction_attempts ?? 0,
    reviewReasons: r.review_reasons ?? [],
    ...(r.version != null ? { version: Number(r.version) } : {}),
  };
}

export async function getLead(q: Queryable, tenantId: string, id: string): Promise<LeadRow | null> {
  if (!isUuid(id)) return null;
  const r = await q.query("select * from lead where tenant_id = $1 and id = $2 and deleted_at is null", [tenantId, id]);
  return r.rows[0] ? toLead(r.rows[0]) : null;
}

// lists and exports never read the card image (up to 5 MB each) or the OCR text; a pending
// image only shows as a marker.
const LIST_COLUMNS = `l.id, l.tenant_id, l.event_id, l.status, l.source, l.contact, l.answers, l.consent, l.notes, l.captured_by,
  l.captured_by_principal, l.captured_at, l.completed_at, l.raw_qr, l.score_override, l.trace_id, l.content_hash, l.locale,
  l.created_at, l.extraction_attempts, l.review_reasons, l.version,
  case when l.card_image is not null then '(pending extraction)' end as card_image`;

export async function listLeads(
  q: Queryable,
  tenantId: string,
  opts: { visible: readonly string[] | null; eventId?: string; limit?: number },
) {
  const r = await q.query(
    `select ${LIST_COLUMNS}, s.status as sync_status, s.crm_id, s.action as sync_action, s.reason as sync_reason, s.attempts as sync_attempts, s.updated_at as sync_at
     from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
     where l.tenant_id = $1 and l.deleted_at is null and ($2::uuid[] is null or l.event_id = any($2)) and ($3::uuid is null or l.event_id = $3)
     order by l.captured_at desc, l.id limit $4`,
    [tenantId, opts.visible, opts.eventId ?? null, opts.limit ?? 10_000],
  );
  return r.rows.map((row) => ({
    ...toLead(row),
    sync: toSync(
      row.sync_status
        ? {
            status: row.sync_status,
            crm_id: row.crm_id,
            action: row.sync_action,
            reason: row.sync_reason,
            attempts: row.sync_attempts,
            updated_at: row.sync_at,
          }
        : null,
    ),
  }));
}

export function toSync(r: any | null): SyncState {
  if (!r || r.status === "pending") return { status: "pending" };
  const at = new Date(r.updated_at).toISOString();
  if (r.status === "synced") return { status: "synced", crmId: r.crm_id, action: r.action, at };
  if (r.status === "review") return { status: "review", reason: r.reason ?? "", at };
  if (r.status === "csv_only") return { status: "csv_only", reason: r.reason ?? "", at };
  return { status: "error", reason: r.reason ?? "", attempts: r.attempts, at };
}

export async function getSync(q: Queryable, tenantId: string, leadId: string): Promise<SyncState> {
  const r = await q.query("select * from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
    tenantId,
    leadId,
  ]);
  return toSync(r.rows[0] ?? null);
}

export async function setSync(
  tx: Tx,
  leadId: string,
  s:
    | { status: "pending" }
    | { status: "synced"; crmId: string; action: string }
    | { status: "error"; reason: string; attempts: number },
) {
  await tx.q(
    `insert into lead_sync (tenant_id, lead_id, target, status, crm_id, action, reason, attempts, updated_at)
     values ($1, $2, 'crm', $3, $4, $5, $6, $7, now())
     on conflict (tenant_id, lead_id, target) do update set status = excluded.status, crm_id = excluded.crm_id,
       action = excluded.action, reason = excluded.reason, attempts = excluded.attempts, updated_at = now()`,
    [
      tx.ctx.tenantId,
      leadId,
      s.status,
      s.status === "synced" ? s.crmId : null,
      s.status === "synced" ? s.action : null,
      s.status === "error" ? s.reason : null,
      s.status === "error" ? s.attempts : 0,
    ],
  );
}

export async function writeLead(
  tx: Tx,
  l: Lead,
  meta: { status: string; traceId: string; contentHash: string; principalRef: string },
): Promise<{ created: boolean }> {
  const r = await tx.q(
    `insert into lead (tenant_id, id, event_id, status, source, contact, answers, consent, notes, captured_by, captured_by_principal,
        captured_at, completed_at, card_image, raw_qr, score_override, trace_id, content_hash, ocr_text, locale)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
     on conflict (tenant_id, id) do update set status = excluded.status, source = excluded.source, contact = excluded.contact,
       answers = excluded.answers, consent = excluded.consent, notes = excluded.notes, captured_by = excluded.captured_by,
       captured_at = excluded.captured_at, completed_at = excluded.completed_at, card_image = excluded.card_image,
       raw_qr = excluded.raw_qr, score_override = excluded.score_override, content_hash = excluded.content_hash,
       ocr_text = excluded.ocr_text, locale = excluded.locale,
       updated_at = now(), version = lead.version + 1
     returning (xmax = 0) as created`,
    [
      tx.ctx.tenantId,
      l.id,
      l.eventId,
      meta.status,
      l.source,
      l.contact,
      l.answers,
      l.consent ?? null,
      l.notes ?? null,
      l.capturedBy,
      meta.principalRef,
      l.capturedAt,
      l.completedAt ?? null,
      l.cardImage ?? null,
      l.rawQr ?? null,
      l.scoreOverride ?? null,
      meta.traceId,
      meta.contentHash,
      l.ocrText ?? null,
      l.locale ?? null,
    ],
  );
  // no row: the erased-lead guard dropped the write
  return { created: r.rows[0]?.created ?? false };
}

export async function logAttempt(
  tx: Tx,
  leadId: string,
  outcome: "ok" | "error" | "info",
  message: string,
  traceId?: string,
) {
  await tx.q("insert into sync_attempt (tenant_id, lead_id, outcome, message, trace_id) values ($1, $2, $3, $4, $5)", [
    tx.ctx.tenantId,
    leadId,
    outcome,
    message,
    traceId ?? null,
  ]);
}

export async function attempts(q: Queryable, tenantId: string, leadId: string) {
  const r = await q.query(
    "select at, outcome, message, trace_id from sync_attempt where tenant_id = $1 and lead_id = $2 order by id",
    [tenantId, leadId],
  );
  return r.rows.map((x) => ({
    at: new Date(x.at).toISOString(),
    leadId,
    outcome: x.outcome,
    msg: x.message,
    traceId: x.trace_id,
  }));
}

// ---------- tenant ----------
export async function getTenant(q: Queryable, tenantId: string) {
  const r = await q.query(
    "select id, name, residency, created_at, llm_non_eu_opt_in, llm_budget_usd_month from tenant where id = $1",
    [tenantId],
  );
  const t = r.rows[0];
  return t
    ? {
        id: t.id as string,
        name: t.name as string,
        residency: t.residency as "eu" | "sovereign",
        createdAt: new Date(t.created_at).toISOString(),
        nonEuOptIn: t.llm_non_eu_opt_in === true,
        budgetUsdMonth: Number(t.llm_budget_usd_month),
      }
    : null;
}

export { isUuid };

// @relation(REQ-NF-060, scope=range_start)
// ---------- extraction runs (SPEC-08): provenance + confidence per field, no values ----------
export interface ExtractionRunInput {
  id: string;
  leadId?: string;
  trigger: "api" | "backfill";
  result: ExtractionResult;
  queueMs?: number;
  /** per-tenant HMAC key: field values are stored only as keyed hashes (to detect user edits) */
  hashKey: string;
  createdBy?: string;
}
// @relation(REQ-NF-060, scope=range_end)

/** Per-tenant key for input and value hashes: HMAC(server secret, tenant id). */
export const tenantHashKey = (secret: string, tenantId: string) =>
  createHmac("sha256", secret).update(tenantId).digest("hex");
export const valueHash = (key: string, v: string) => createHmac("sha256", key).update(v).digest("hex").slice(0, 32);

export async function insertExtractionRun(tx: Tx, r: ExtractionRunInput) {
  const res = r.result;
  const fields = Object.fromEntries(
    Object.entries(res.detail).map(([k, d]) => [
      k,
      {
        confidence: d.confidence,
        source: d.source,
        inferred: d.inferred,
        issues: d.issues,
        ...d.provenance,
        vh: valueHash(r.hashKey, d.value),
      },
    ]),
  );
  await tx.q(
    `insert into extraction_run (tenant_id, id, lead_id, trigger, input_hash, model, route, region, prompt_version, fallback_used, authoritative, fields, needs_review, review_reasons, timings, in_tok, out_tok, cached_tok, cost_usd, created_by)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
    [
      tx.ctx.tenantId,
      r.id,
      r.leadId ?? null,
      r.trigger,
      res.inputHash,
      res.provenance.model,
      res.provenance.route,
      res.provenance.region,
      res.provenance.promptVersion,
      res.fallbackUsed,
      res.authoritative,
      fields,
      res.needsReview,
      res.reviewReasons,
      { ...res.timings, ...(r.queueMs !== undefined ? { queueMs: r.queueMs } : {}) },
      res.usage.inputTokens,
      res.usage.outputTokens,
      res.usage.cachedTokens,
      res.costUsd,
      r.createdBy ?? null,
    ],
  );
}

/** Latest run for a lead (review hold and authoritative re-run decisions). */
export async function latestRun(q: Queryable, tenantId: string, leadId: string) {
  const r = await q.query(
    "select trigger, authoritative, needs_review, review_reasons, fields from extraction_run where tenant_id = $1 and lead_id = $2 order by at desc limit 1",
    [tenantId, leadId],
  );
  const x = r.rows[0];
  return x
    ? {
        trigger: x.trigger as "api" | "backfill",
        authoritative: x.authoritative as boolean,
        needsReview: x.needs_review as string[],
        reviewReasons: x.review_reasons as string[],
        fields: x.fields as Record<string, { vh?: string }>,
      }
    : null;
}

/** GDPR erasure of a lead: its extraction runs go too. */
export async function eraseExtractionRuns(tx: Tx, leadId: string) {
  await tx.q("delete from extraction_run where tenant_id = $1 and lead_id = $2", [tx.ctx.tenantId, leadId]);
}

export async function extractionRuns(q: Queryable, tenantId: string, leadId: string) {
  const r = await q.query(
    `select id, trigger, model, route, region, prompt_version, fallback_used, authoritative, fields, needs_review, review_reasons, timings, cost_usd, at, created_by
     from extraction_run where tenant_id = $1 and lead_id = $2 order by at desc limit 20`,
    [tenantId, leadId],
  );
  return r.rows.map((x) => ({
    id: x.id,
    trigger: x.trigger,
    model: x.model,
    route: x.route,
    region: x.region,
    promptVersion: x.prompt_version,
    fallbackUsed: x.fallback_used,
    authoritative: x.authoritative,
    fields: Object.fromEntries(
      Object.entries(x.fields as Record<string, Record<string, unknown>>).map(([k, v]) => [
        k,
        Object.fromEntries(Object.entries(v).filter(([f]) => f !== "vh")),
      ]),
    ),
    needsReview: x.needs_review,
    reviewReasons: x.review_reasons,
    timings: x.timings,
    costUsd: Number(x.cost_usd),
    at: new Date(x.at).toISOString(),
  }));
}
