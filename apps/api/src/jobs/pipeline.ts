// @relation(REQ-NF-003, scope=file)
// Job handlers (ADR-005 amendment): extraction backfill, CRM push, CRM backfill. Idempotent: a re-run
// after success is a no-op (synced state + the connector-sdk step journal). Retryable failures throw
// so the runner retries with backoff; terminal failures are recorded and do not throw.
// The push runs the connector-sdk sync (SPEC-11/12): local entity resolution, scored CRM
// matching, complement-only writes, review hand-off (SPEC-15), CRM rate limits (rescheduled, and
// excluded from the latency), and a lease so a lead is never pushed by two workers.
import { decodeHlc, isHlc } from "@leadfair/sync-core";
import { createHash, randomUUID } from "node:crypto";
import { canonical, type Db, type Tx } from "@leadfair/db";
import { ErThresholds, INPUT_LIMITS, type EventConfig, type Lead } from "@leadfair/domain";
import { answerSummary, effectiveAnswers, score, validate } from "@leadfair/questionnaire-engine";
import {
  CallMeter,
  ConnectorError,
  explain,
  redactText,
  syncAccount,
  syncLead,
  syncMany,
  withMeter,
  type AccountOutcome,
  type CanonicalLead,
  type Resolution,
  type SyncOutcome,
  type SyncRequest,
} from "@leadfair/connector-sdk";
import type { ContactFields, MappingDoc } from "@leadfair/domain";
import type { Extractor, ExtractionResult } from "@leadfair/extraction";
import type { JobContext, JobPayload, JobRunner } from "@leadfair/jobs";
import type { CrmResolver, ResolvedCrm } from "../crm/resolver.ts";
import {
  claimEntities,
  hintsOf,
  linkEntities,
  releaseEntities,
  resolveLocal,
  type LocalResolution,
} from "../crm/entities.ts";
import { PgStepJournal } from "../crm/store.ts";
import {
  CONFLICT_REASON,
  CORRECTION_SENT,
  dealRequest,
  keyedHash,
  writtenLookup,
  loadConversation,
  loadNotes,
  noteRequests,
  openConflictReview,
  ownerCrmId,
  recordNotes,
  recordWritten,
  type Conversation,
} from "../crm/writemodel.ts";
import {
  INCIDENT_DEFAULTS,
  JOB_CRM_PROBE,
  onHealthy,
  onOutage,
  outageCause,
  scheduleProbe,
  type IncidentConfig,
  type OutageDeps,
} from "../crm/incidents.ts";
import { registerRoutingJobs } from "../routing/digest.ts";
import type { MailProvider } from "../mail/provider.ts";
import { als, log } from "../obs/log.ts";
import { justAbove, providerStamp } from "../sync/clock.ts";
import {
  eventConfig,
  getEvent,
  getLead,
  getSync,
  getTenant,
  insertExtractionRun,
  latestRun,
  logAttempt,
  setSync,
  tenantHashKey,
  valueHash,
  type EventRow,
  type LeadRow,
} from "../repo.ts";

export const JOB_EXTRACT = "extract.backfill";
export const JOB_CRM_PUSH = "crm.push";
export const JOB_CRM_BACKFILL = "crm.backfill";

export interface JobDeps {
  /** server secret for per-tenant hash keys (keys.ts) */
  hashSecret: string;
  /** per-call model deadline in the backfill, default 30 s */
  extractCallTimeoutMs?: number;
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  extractor: Extractor;
  /** lease length and heartbeat of a running push; defaults 60 s / 15 s */
  push?: { leaseMs?: number; heartbeatMs?: number };
  /**
   * Hosted edition (SPEC-22, ADR-017): may this event's leads go to the CRM? Absent = no licensing (the
   * self-hosted edition). A refused lead waits (lead_sync.reason); buying the pass runs the CRM backfill.
   */
  licence?: (
    db: Db,
    tenantId: string,
    eventId: string,
    leadId: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
  // @relation(US-337, scope=range_start)
  /** Outage threshold (2 min), probe and quiet-retry intervals */
  incident?: Partial<IncidentConfig>;
  // @relation(US-337, scope=range_end)
  // @relation(US-337-AC2, US-344-AC3, scope=range_start)
  /** CRM reconnect mail and owner digest: the mail provider */
  mail?: MailProvider;
  // @relation(US-337-AC2, US-344-AC3, scope=range_end)
  mailFrom?: string;
  consoleUrl?: string;
  /** owner digest cron (default daily 07:00 UTC); false = not scheduled (tests run it directly) */
  digestCron?: string | false;
}

/** The contact data a human decision was made on */
export const contactBasis = (contact: Lead["contact"]) =>
  createHash("sha256").update(canonical(contact)).digest("hex").slice(0, 16);

/**
 * The CRM sees the derived marketing permission (booth consent + DOI confirmed for the
 * current address, not withdrawn or suppressed: SQL lead_marketing_permission), never the raw booth flag.
 */
export async function marketingPermission(db: Db, tenantId: string, leadId: string): Promise<boolean> {
  return Boolean(
    (await db.read(tenantId, (q) => q.query("select lead_marketing_permission($1, $2) as ok", [tenantId, leadId])))
      .rows[0]?.ok,
  );
}

const CONTACT_TYPE_LABEL: Record<string, string> = {
  customer: "customer",
  prospect: "prospect",
  competitor: "competitor",
  applicant: "applicant",
  press: "press",
  other: "other",
};

/**
 * The conversation activity: one per conversation, with its own answers, intention,
 * rating, contact type and owner. Notes are not in it: every note entry is its own CRM note;
 * the legacy lead.notes field is never read (its value is the legacy note entry).
 */
export function noteFor(
  ev: EventConfig,
  lead: Lead,
  permitted = false,
  conv: Partial<Conversation> & { notes?: number } = {},
): string {
  const s = score(ev.questionnaire, lead);
  const lines = [
    `Lead captured at ${ev.name} (${lead.capturedAt.slice(0, 10)}) by ${lead.capturedBy}, source: ${lead.source}`,
    `Lead score: ${s.score}/100${s.overridden ? ` (override, computed ${s.computed}: ${lead.scoreOverride!.reason})` : ""}`,
    // the level's label on the event's scale (rating switched off or unrated: "not rated")
    `Rating: ${conv.ratingLabel ?? (conv.ratingLabel === undefined ? conv.rating : null) ?? "not rated"}`,
    `Contact type: ${conv.contactType ? (CONTACT_TYPE_LABEL[conv.contactType] ?? conv.contactType) : "not set"}`,
    `Intention: ${conv.intention ?? "no topic yet"}`,
    `Owner: ${conv.ownerLabel ?? "not assigned"}`,
    `Marketing email consent: ${permitted ? `yes, confirmed by e-mail (booth ${lead.consent?.capturedAt}, notice ${lead.consent?.noticeVersion})` : lead.consent?.marketingEmail ? "not yet (given at the booth, e-mail confirmation open or withdrawn)" : "no"}`,
    "",
    answerSummary(ev.questionnaire, lead.answers),
  ];
  return lines.join("\n");
}

/** Everything a mapping can read (connector-sdk CanonicalLead). Hidden-branch answers are dropped. */
export function toCanonical(
  ev: EventRow,
  lead: Lead,
  permitted = false,
  conv: Partial<Conversation> & { notes?: number; ownerCrmId?: string } = {},
): CanonicalLead {
  const extra = {
    // the CRM rating field receives the level's CRM value (Hot / Warm / Cold by default)
    ...((conv.ratingCrm ?? (conv.ratingCrm === undefined ? conv.rating : null))
      ? { rating: (conv.ratingCrm ?? conv.rating)! }
      : {}),
    ...(conv.contactType ? { contactType: conv.contactType } : {}),
    ...(conv.intention ? { intention: conv.intention } : {}),
    ...((conv.ownerEmail ?? conv.ownerLabel) ? { owner: (conv.ownerEmail ?? conv.ownerLabel)! } : {}),
    ...(conv.ownerCrmId ? { ownerCrmId: conv.ownerCrmId } : {}),
  };
  return {
    id: lead.id,
    contact: lead.contact,
    answers: effectiveAnswers(ev.questionnaire, lead.answers),
    questions: ev.questionnaire.questions.map((q) => ({
      id: q.id,
      label: q.label,
      type: q.type,
      ...(q.options ? { options: q.options } : {}),
    })),
    // lead.notes is not a mapping source any more (note entries are pushed one by one)
    lead: {
      source: lead.source,
      score: score(ev.questionnaire, lead).score,
      capturedAt: lead.capturedAt,
      capturedBy: lead.capturedBy,
      ...(lead.completedAt ? { completedAt: lead.completedAt } : {}),
      ...extra,
    },
    event: { id: ev.id, name: ev.name, ...(ev.startsOn ? { startsOn: ev.startsOn } : {}) },
    // the mapping source consent.marketingEmail is the effective permission
    ...(lead.consent ? { consent: { ...lead.consent, marketingEmail: permitted } } : {}),
    answerSummary: answerSummary(ev.questionnaire, lead.answers),
    activityBody: noteFor(eventConfig(ev), lead, permitted, conv),
  };
}

export const needsExtraction = (l: Lead) => Boolean(l.cardImage && !l.contact.lastName && !l.contact.email);

// @relation(REQ-F-071, REQ-NF-067, scope=range_start)
/**
 * Card-level reasons that hold a lead from the CRM until a person reviews it (minimal,
 * "no CRM write"). Sync path (the user saw the highlighted fields in the app): injection
 * and illegible cards. Backfill path (nobody looked yet): any review flag, field or card.
 */
export const HOLD_ALWAYS = ["injection_suspected", "not_legible", "no_contact_data"];
// @relation(REQ-F-071, REQ-NF-067, scope=range_end)
/** a field clock written by a device (a person on the phone), not by the server or the extraction */
export const confirmedOnDevice = (clock: string | undefined) =>
  Boolean(clock && isHlc(clock) && decodeHlc(clock).node !== "server");
export function holdReasons(
  run: { trigger: "api" | "backfill"; needsReview: string[]; reviewReasons: string[] } | null,
): string[] {
  if (!run) return [];
  const card = run.reviewReasons.filter((r) => HOLD_ALWAYS.includes(r));
  if (run.trigger === "api") return card;
  return [...new Set([...run.reviewReasons, ...run.needsReview.filter((f) => f !== "card").map((f) => `review:${f}`)])];
}

/**
 * Next step for a completed lead, inside the caller's transaction:
 *   extraction (image only, never attempted) | authoritative re-run (sync result was not
 *   authoritative) | hold for review | CRM push. At most one backfill extraction per lead:
 *   no job can re-enqueue extraction for itself. The CRM push itself may still end in
 *   the dedupe review (lead_sync.status = 'review'); see the lead state model in README.
 */
export async function enqueueSync(
  jobs: JobRunner,
  tx: Tx,
  lead: Lead,
  traceId: string,
  opts: { reviewed?: boolean; restartClock?: boolean } = {},
) {
  const tenantId = tx.ctx.tenantId;
  const payload: JobPayload = { tenantId, leadId: lead.id, traceId };
  const key = `lead:${tenantId}:${lead.id}`;
  // @relation(REQ-NF-003, scope=range_start)
  // clock: starts when the lead is ready; a review decision restarts it.
  await tx.q(
    `insert into sync_latency (tenant_id, lead_id, ready_at) values ($1, $2, now()) on conflict (tenant_id, lead_id) do ${opts.restartClock ? "update set ready_at = now(), synced_at = null" : "nothing"}`,
    [tenantId, lead.id],
  );
  // @relation(REQ-NF-003, scope=range_end)
  const st = (
    await tx.q("select extraction_attempts, status from lead where tenant_id = $1 and id = $2", [tenantId, lead.id])
  ).rows[0];
  const attempted = (st?.extraction_attempts ?? 0) > 0;
  const run = await latestRun(tx.client, tenantId, lead.id);
  if (!attempted && lead.cardImage && (needsExtraction(lead) || (run?.trigger === "api" && !run.authoritative))) {
    await jobs.enqueue(tx.client, JOB_EXTRACT, payload, { jobKey: key, queue: key });
    return "extract" as const;
  }
  // A lead a reviewer released, or one already in the CRM, is not held again when a device edit
  // re-queues its push (re-push after sync; the review decision covered this run).
  const crmState = (
    await tx.q("select status from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
      tenantId,
      lead.id,
    ])
  ).rows[0]?.status as string | undefined;
  // One state at a time: a lead the push already took (dedupe review, synced) is never held.
  const released =
    opts.reviewed ||
    st?.status === "reviewed" ||
    st?.status === "synced" ||
    crmState === "review" ||
    crmState === "synced";
  // @relation(US-222-AC2, scope=range_start)
  // A field a person confirmed on the phone (a device write to it after the
  // AI filled it) is no longer a reason to hold; card-level reasons stay
  const clocks =
    released || !run
      ? {}
      : (((await tx.q("select field_hlc from lead where tenant_id = $1 and id = $2", [tenantId, lead.id])).rows[0]
          ?.field_hlc ?? {}) as Record<string, string>);
  // @relation(US-222-AC2, scope=range_end)
  const hold = released
    ? []
    : holdReasons(run).filter((r) => !(r.startsWith("review:") && confirmedOnDevice(clocks[`contact.${r.slice(7)}`])));
  if (hold.length) {
    await tx.q(
      "update lead set status = 'needs_review', review_reasons = $3, updated_at = now() where tenant_id = $1 and id = $2",
      [tenantId, lead.id, hold],
    );
    await tx.audit("lead.held_for_review", "lead", lead.id, { reasons: hold });
    await logAttempt(tx, lead.id, "info", `held for review: ${hold.join(", ")}`, traceId);
    return "hold" as const;
  }
  await jobs.enqueue(tx.client, JOB_CRM_PUSH, payload, { jobKey: key, queue: key });
  return "push" as const;
}

/**
 * A lead already pushed to the CRM was edited (device upload, version change during the push):
 * push it again to the same CRM record. The committed person/organization
 * steps are forgotten so the push re-links through the known entity link instead of replaying. A
 * record the push created takes the edited contact fields (overwrite); a record that already existed
 * in the CRM is only complemented.
 */
export async function requeueAfterEdit(
  jobs: JobRunner,
  tx: Tx,
  lead: Lead,
  traceId: string,
  changedContact: readonly string[],
) {
  const tenantId = tx.ctx.tenantId;
  await setSync(tx, lead.id, { status: "pending" });
  // @relation(US-205b, scope=range_start)
  // Every corrected field is a guarded overwrite: written only while the CRM still holds
  // the value we wrote (crm_written), otherwise a review item; never a blind overwrite
  if (changedContact.length) {
    await tx.q(
      "update lead_sync set edited_fields = (select array_agg(distinct f) from unnest(coalesce(edited_fields, '{}') || $3::text[]) f) where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [tenantId, lead.id, [...changedContact]],
    );
  }
  // @relation(US-205b, scope=range_end)
  await tx.q("delete from crm_link where tenant_id = $1 and idem_key = any($2)", [
    tenantId,
    [`${lead.id}:person`, `${lead.id}:organization`],
  ]);
  await logAttempt(
    tx,
    lead.id,
    "info",
    `edited after the CRM push (${changedContact.length ? changedContact.join(", ") : "no contact fields"}); pushing again to the same record`,
    traceId,
  );
  return enqueueSync(jobs, tx, lead, traceId);
}

/**
 * Merge an extraction into the lead contact under the HLC field clocks.
 * - An empty field that no person has written (no field clock) takes the extracted value, stamped
 *   just below the capture time, so any value a person typed after the capture still wins.
 * - A field someone wrote or cleared (has a clock) is kept, except on the authoritative re-run of
 *   a non-authoritative sync result: a value that is still exactly the earlier AI value
 *   takes the new value, stamped just above that field's clock, so a device edit made after the
 *   AI value (even one still offline) still wins on upload.
 */
export function mergeExtraction(
  current: Record<string, string | undefined>,
  fieldHlc: Record<string, string>,
  capturedAtIso: string,
  r: Pick<ExtractionResult, "fields">,
  prior: { fields: Record<string, { vh?: string }> } | null,
  key: string,
): { contact: ContactFields; clocks: Record<string, string>; filled: string[] } {
  const contact = { ...stripEmpty(current) } as Record<string, string>;
  const clocks = { ...fieldHlc };
  const filled: string[] = [];
  let seq = 0;
  for (const [k, raw] of Object.entries(stripEmpty(r.fields as Record<string, string | undefined>))) {
    // A read card value is cut to the global contact field limit like every other capture path
    const v = raw === undefined ? raw : raw.slice(0, INPUT_LIMITS.contactField);
    const path = `contact.${k}`;
    const cur = contact[k];
    const clock = clocks[path];
    if (!cur && !clock) {
      contact[k] = v!;
      clocks[path] = providerStamp(capturedAtIso, seq++);
      filled.push(k);
    } else if (
      prior &&
      cur &&
      cur !== v &&
      prior.fields[k]?.vh !== undefined &&
      prior.fields[k]!.vh === valueHash(key, cur)
    ) {
      contact[k] = v!;
      clocks[path] = clock ? justAbove(clock) : providerStamp(capturedAtIso, seq++);
      filled.push(k);
    }
  }
  return { contact: contact as ContactFields, clocks, filled };
}

const system = (id: string, tenantId: string, runId: string) => ({
  tenantId,
  actor: { type: "system" as const, id },
  runId,
});

function dataUrlParts(u: string) {
  const m = /^data:(image\/(?:jpeg|png|webp));base64,(.+)$/.exec(u);
  if (!m) throw new ConnectorError("cardImage is not a base64 data URL (jpeg/png/webp)", false);
  return { mediaType: m[1] as "image/jpeg" | "image/png" | "image/webp", base64: m[2]! };
}
const stripEmpty = (o: Record<string, string | undefined>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v && v.trim() !== ""));

async function recordFailure(
  d: JobDeps,
  p: JobPayload,
  ctx: JobContext,
  e: unknown,
  step: string,
  integrationKey?: string,
) {
  const ce = e instanceof ConnectorError ? e : null;
  const retryable = ce ? ce.retryable : true;
  // error text is stored and shown only after redaction
  const reason = redactText((e as Error).message).slice(0, 2000);
  const terminal = !retryable || ctx.lastAttempt;
  await d.db.command(system(step, p.tenantId, ctx.jobId), async (tx) => {
    await setSync(tx, p.leadId!, { status: "error", reason, attempts: terminal ? ctx.maxAttempts : ctx.attempt });
    await tx.q(
      "update lead_sync set error_code = $3, error_detail = $4, integration_key = coalesce($5, integration_key) where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [
        p.tenantId,
        p.leadId,
        ce?.code ?? (ce ? `HTTP_${ce.status ?? "ERR"}` : "INTERNAL"),
        ce
          ? {
              status: ce.status ?? null,
              retryable,
              ambiguous: ce.ambiguous,
              details: ce.details.map((x) => ({ ...x, message: redactText(x.message) })),
            }
          : null,
        integrationKey ?? null,
      ],
    );
    await logAttempt(
      tx,
      p.leadId!,
      "error",
      `${step} error (attempt ${ctx.attempt}${terminal ? ", final" : ""}): ${reason}`,
      p.traceId,
    );
    if (terminal)
      await tx.audit("lead.sync_failed", "lead", p.leadId!, {
        step,
        attempts: ctx.attempt,
        retryable,
        code: ce?.code ?? null,
      });
    // A terminally failed extraction counts as attempted: nothing re-enqueues it by itself.
    if (terminal && step === JOB_EXTRACT)
      await tx.q("update lead set extraction_attempts = extraction_attempts + 1 where tenant_id = $1 and id = $2", [
        p.tenantId,
        p.leadId,
      ]);
  });
  log(terminal ? "error" : "warn", `${step} failed`, {
    leadId: p.leadId,
    attempt: ctx.attempt,
    terminal,
    retryable,
    code: ce?.code,
  });
  if (!terminal) throw e; // runner retries with backoff
}

// ---------------------------------------------------------------- leases
const LEASE_MS = 60_000;
/** One pusher per lead (per-lead job vs. batch backfill). No transaction stays open meanwhile. */
export async function claimLease(
  db: Db,
  tenantId: string,
  leadId: string,
  owner: string,
  ms = LEASE_MS,
): Promise<boolean> {
  const r = await db.command({ tenantId, actor: { type: "system", id: "crm-push" } }, (tx) =>
    tx.q(
      `update lead_sync set lease_until = now() + ($4 || ' milliseconds')::interval, lease_owner = $3
       where tenant_id = $1 and lead_id = $2 and target = 'crm' and (lease_until is null or lease_until < now() or lease_owner = $3)`,
      [tenantId, leadId, owner, String(ms)],
    ),
  );
  return (r.rowCount ?? 0) > 0;
}
export async function releaseLease(db: Db, tenantId: string, leadId: string, owner: string) {
  await db.command({ tenantId, actor: { type: "system", id: "crm-push" } }, (tx) =>
    tx.q(
      "update lead_sync set lease_until = null, lease_owner = null where tenant_id = $1 and lead_id = $2 and target = 'crm' and lease_owner = $3",
      [tenantId, leadId, owner],
    ),
  );
}

async function reschedule(d: JobDeps, p: JobPayload, ctx: JobContext, ms: number, why: string) {
  const key = `lead:${p.tenantId}:${p.leadId}`;
  await d.db.command(system(JOB_CRM_PUSH, p.tenantId, ctx.jobId), async (tx) => {
    await logAttempt(tx, p.leadId!, "info", `${why}; next try in ${Math.round(ms / 1000)} s`, p.traceId);
    await d.jobs.enqueue(
      tx.client,
      JOB_CRM_PUSH,
      { tenantId: p.tenantId, leadId: p.leadId!, traceId: p.traceId! },
      { jobKey: key, queue: key, runAt: new Date(Date.now() + ms) },
    );
  });
}

// ---------------------------------------------------------------- push
async function thresholds(db: Db, tenantId: string): Promise<ErThresholds> {
  const r = await db.read(tenantId, (q) => q.query("select settings from tenant where id = $1", [tenantId]));
  const parsed = ErThresholds.safeParse(r.rows[0]?.settings?.entityResolution ?? {});
  return parsed.success ? parsed.data : { auto: 0.92, review: 0.7 };
}

/** Latest human decision per role for this lead and CRM (review queue, SPEC-15). */
async function decisionsFor(
  db: Db,
  tenantId: string,
  lead: Lead,
  key: string,
): Promise<NonNullable<SyncRequest["decisions"]>> {
  const rows = (
    await db.read(tenantId, (q) =>
      q.query(
        "select distinct on (role) role, decision, candidate, basis from match_decision where tenant_id = $1 and lead_id = $2 and source = 'crm' and decided_by = 'human' and integration_key = $3 order by role, id desc",
        [tenantId, lead.id, key],
      ),
    )
  ).rows;
  const out: Record<string, Resolution> = {};
  const basis = contactBasis(lead.contact);
  for (const r of rows) {
    // A decision about other contact data (the lead was edited since) no longer applies
    if (r.basis && r.basis !== basis) continue;
    if ((r.decision === "link" || r.decision === "merge") && r.candidate?.id)
      out[r.role] = {
        action: "link",
        ref: { object: r.candidate.object, id: r.candidate.id },
        overwrite: r.candidate.overwrite ?? [],
      };
    if (r.decision === "create" || r.decision === "reject") out[r.role] = { action: "create", allowDuplicate: true };
  }
  return out;
}

/** The CRM external id of a record is our local contact / organization id (shared by all its reports) */
const entityKeys = (l: LocalResolution) => ({
  person: l.contactId,
  ...(l.organizationId ? { organization: l.organizationId } : {}),
});

// @relation(US-211, US-218-AC2, US-206-AC2, scope=range_start)
/** Minimum lead: the contact types without a sales questionnaire */
export const NON_SALES_TYPES = ["competitor", "applicant", "press", "other"];
// @relation(US-211, US-218-AC2, US-206-AC2, scope=range_end)

// @relation(US-206, scope=range_start)
/**
 * A minimum lead skips the required-answers check (not the identity check): a non-sales contact type, a
 * conversation whose person carries no identity key (no e-mail, no badge: no-scan / type-in;
 * the "No scan" marker is local on the phone), or one the organiser
 * import created (import_row outcome created; captured_by "Organiser export" until the import has
 * its own table).
 */
export async function minimumLead(db: Db, tenantId: string, lead: Lead): Promise<boolean> {
  const r = await db
    .read(tenantId, (q) =>
      q.query(
        `select l.contact_type = any($3::text[]) as non_sales, (l.person_id is null or not exists (select 1 from person_key k where k.tenant_id = l.tenant_id and k.person_id = l.person_id)) as no_person, l.captured_by like 'Organiser export%' as imported,
              case when to_regclass('public.import_row') is not null then (select exists (select 1 from import_row i where i.tenant_id = l.tenant_id and i.lead_id = l.id and i.outcome = 'created')) else false end as import_row
       from lead l where l.tenant_id = $1 and l.id = $2`,
        [tenantId, lead.id, NON_SALES_TYPES],
      ),
    )
    .catch(async () =>
      db.read(tenantId, (q) =>
        q.query(
          "select l.contact_type = any($3::text[]) as non_sales, (l.person_id is null or not exists (select 1 from person_key k where k.tenant_id = l.tenant_id and k.person_id = l.person_id)) as no_person, l.captured_by like 'Organiser export%' as imported, false as import_row from lead l where l.tenant_id = $1 and l.id = $2",
          [tenantId, lead.id, NON_SALES_TYPES],
        ),
      ),
    );
  const x = r.rows[0];
  return Boolean(x && (x.non_sales || x.no_person || x.imported || x.import_row));
}
// @relation(US-206, scope=range_end)

// @relation(US-206-AC2, scope=range_start)
/**
 * A conversation without a person: typed in (no-scan / type-in / web, not a card,
 * badge or QR capture) and no name, e-mail or phone at all. Derived from the data, so web capture and `/v1` behave
 * the same; the phone's "No scan" marker stays local.
 */
export function withoutPerson(lead: Pick<Lead, "contact" | "source">): boolean {
  const c = lead.contact;
  return (
    lead.source === "manual" &&
    ![c.email, c.firstName, c.lastName, c.phone, c.mobile].some((v) => typeof v === "string" && v.trim() !== "")
  );
}
// @relation(US-206-AC2, scope=range_end)

/** "person" = the usual push; "account" = a conversation without a person (activity on the matching account or CSV-only) */
function precheck(ev: EventRow, lead: Lead, minimum = false): "person" | "account" {
  const v = validate(ev.questionnaire, lead.answers);
  if (!v.canComplete && !minimum)
    throw new ConnectorError(`required answers missing: ${v.missingRequired.join(", ")}`, false, undefined, {
      code: "INCOMPLETE",
    });
  if (!lead.contact.email && !(lead.contact.lastName && lead.contact.company)) {
    if (withoutPerson(lead)) return "account";
    throw new ConnectorError(
      "need email, or last name + company, to match and create a CRM contact",
      false,
      undefined,
      { code: "INSUFFICIENT_IDENTITY" },
    );
  }
  return "person";
}

// @relation(US-206-AC2, scope=range_start)
/** The reason a CSV-only conversation carries (console, device crm_reason) */
export const CSV_ONLY_REASON = (why: string) => `Not in the CRM: ${why}. The conversation is in the CSV export.`;
// @relation(US-206-AC2, scope=range_end)

async function handOffToReview(
  d: JobDeps,
  tenantId: string,
  row: LeadRow,
  crm: ResolvedCrm,
  out: Extract<SyncOutcome, { status: "review" }>,
  runId: string,
) {
  // only the match fields of the candidates are kept, never the full CRM record
  const candidates = out.candidates.map((c) => ({
    ref: c.ref,
    fields: c.fields,
    score: c.match.score,
    band: c.band,
    anchor: c.match.anchor,
    contributions: c.match.contributions,
    explanation: explain(c.match),
    source: c.source,
    ...(c.crmConfidence !== undefined ? { crmConfidence: c.crmConfidence } : {}),
  }));
  await d.db.command(system(JOB_CRM_PUSH, tenantId, runId), async (tx) => {
    const id = (
      await tx.q(
        `insert into review_item (tenant_id, type, status, subject_id, event_id, proposal, confidence, created_by)
       values ($1, 'dedupe_crm', 'open', $2, $3, $4, $5, $6)
       on conflict (tenant_id, type, subject_id) where status = 'open' do update set proposal = excluded.proposal, confidence = excluded.confidence, updated_at = now()
       returning id`,
        [
          tenantId,
          row.lead.id,
          row.eventId,
          {
            role: out.role,
            object: out.object,
            integrationKey: crm.key,
            crm: crm.kind,
            reason: out.reason,
            candidates,
          },
          candidates[0]?.score ?? null,
          tx.ctx.actor,
        ],
      )
    ).rows[0].id as string;
    await tx.q(
      "update lead_sync set status = 'review', reason = $3, integration_key = $4, updated_at = now() where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [tenantId, row.lead.id, out.reason, crm.key],
    );
    await logAttempt(
      tx,
      row.lead.id,
      "info",
      `needs review: ${out.reason}; ${out.role} candidates ${candidates.map((c) => `${c.ref.object}/${c.ref.id} ${c.explanation}`).join(" | ")}`,
      row.traceId,
    );
    await tx.audit("review.opened", "review_item", id, {
      type: "dedupe_crm",
      leadId: row.lead.id,
      role: out.role,
      candidates: candidates.map((c) => ({ ref: c.ref, score: c.score, source: c.source })),
    });
  });
}

/** contact fields mapped to a remote target (review items name the fields in words) */
const fieldsOfTarget = (mapping: MappingDoc) => (target: string) =>
  mapping.objects.flatMap((o) =>
    o.fields.filter((f) => f.target === target && f.source.startsWith("contact.")).map((f) => f.source.slice(8)),
  );

async function commitSynced(
  d: JobDeps,
  tenantId: string,
  row: LeadRow,
  crm: ResolvedCrm,
  local: LocalResolution,
  out: Extract<SyncOutcome, { status: "synced" }>,
  meter: CallMeter,
  ctx: JobContext,
  built?: BuiltRequest,
) {
  const leadId = row.lead.id;
  await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), async (tx) => {
    const now = (await tx.q("select version from lead where tenant_id = $1 and id = $2 for update", [tenantId, leadId]))
      .rows[0] as { version: number } | undefined;
    // under the row lock, so a note trigger either ran before (its counter is visible) or waits
    const before =
      (
        await tx.q(
          "select incident_id, notes_rev, edited_fields from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' for update",
          [tenantId, leadId],
        )
      ).rows[0] ?? {};
    await setSync(tx, leadId, { status: "synced", crmId: out.person.ref.id, action: out.person.action });
    // @relation(US-205b, scope=range_start)
    // "Correction sent" or "Your admin will decide"; the booth reads crm_reason
    const corrected = (before.edited_fields ?? []).length > 0;
    // @relation(US-205b, scope=range_end)
    const reason = out.conflicts?.length ? CONFLICT_REASON : corrected ? CORRECTION_SENT : null;
    await tx.q(
      "update lead_sync set integration_key = $3, crm_object = $4, error_code = null, error_detail = null, edited_fields = (select array_agg(f) from unnest(edited_fields) f where not (f = any($6::text[]))), force_fields = null, field_overrides = null, incident_id = null, outage_attempts = 0, outage_since = null, reason = $5 where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [tenantId, leadId, crm.key, out.person.ref.object, reason, built ? built.edited : (before.edited_fields ?? [])],
    );
    // guard hashes, note ids, the conflict review, the outage counters
    await recordWritten(tx, crm.key, leadId, out, hashFor(d, tenantId));
    if (built?.ownerWarning) await logAttempt(tx, leadId, "info", built.ownerWarning, row.traceId);
    if (out.dealError)
      await logAttempt(tx, leadId, "info", `deal not written: ${redactText(out.dealError)}`, row.traceId);
    await recordNotes(tx, crm.key, out);
    if (out.conflicts?.length) {
      await openConflictReview(
        tx,
        { id: leadId, eventId: row.eventId },
        crm,
        out.conflicts,
        fieldsOfTarget(crm.mapping),
      );
      await logAttempt(
        tx,
        leadId,
        "info",
        `correction not written: the CRM value of ${out.conflicts.map((c) => c.target).join(", ")} changed since we wrote it; the CRM admin decides`,
        row.traceId,
      );
    }
    if (before.incident_id)
      await tx.q("update crm_incident set sent_after = sent_after + 1 where tenant_id = $1 and id = $2", [
        tenantId,
        before.incident_id,
      ]);
    await onHealthy(tx, d.jobs, crm.key);
    // @relation(US-301-AC2, scope=range_start)
    // Data minimisation: the OCR text goes once it served its purpose. The card
    // image stays for the office ("the card image" the next morning) until the retention sweep
    // (privacy/retention.ts, cardImagesDays) or an erasure removes it; from now on sealed with the tenant key.
    await sealCardImage(d.crm.cfg.keyring, tx, leadId);
    // @relation(US-301-AC2, scope=range_end)
    await tx.q(
      "update lead set status = 'synced', ocr_text = null, updated_at = now() where tenant_id = $1 and id = $2",
      [tenantId, leadId],
    );
    await linkEntities(tx, crm.key, local.contactId, local.organizationId, out.person.ref, out.organization?.ref);
    for (const [role, s] of [
      ["person", out.person],
      ["organization", out.organization],
    ] as const) {
      if (!s || s.replayed) continue;
      await tx.q(
        "insert into match_decision (tenant_id, lead_id, source, role, integration_key, candidate, score, band, decided_by, decision, reason, actor) values ($1, $2, 'crm', $3, $4, $5, $6, $7, 'auto', $8, $9, 'system:crm-push')",
        [
          tenantId,
          leadId,
          role,
          crm.key,
          s.ref,
          s.match?.score ?? null,
          s.match?.band ?? (s.action === "created" ? "new" : null),
          s.action === "created" ? "create" : "link",
          s.match ? `${s.match.source}: ${s.match.explanation}` : null,
        ],
      );
    }
    await tx.q(
      "update sync_latency set synced_at = coalesce(synced_at, now()), integration_key = $3, crm_ms = coalesce(crm_ms, 0) + $4, rate_limited_ms = coalesce(rate_limited_ms, 0) + $5, calls = coalesce(calls, 0) + $6, attempts = $7 where tenant_id = $1 and lead_id = $2",
      [tenantId, leadId, crm.key, Math.round(meter.crmMs), Math.round(meter.rateLimitedMs), meter.calls, ctx.attempt],
    );
    const m = out.person.match;
    await logAttempt(
      tx,
      leadId,
      "ok",
      out.replayed
        ? `already synced as ${out.person.ref.object}/${out.person.ref.id} (idempotent replay)`
        : `${out.person.action} ${crm.kind} ${out.person.ref.object} ${out.person.ref.id}${out.organization ? `; organization ${out.organization.action} ${out.organization.ref.object} ${out.organization.ref.id}` : ""}; match=${m ? `${m.band} ${m.explanation}` : "none"}; complemented=[${out.person.patched.join(", ")}]; calls=${meter.calls}${meter.rateLimitedMs ? `, rate-limited ${Math.round(meter.rateLimitedMs)} ms` : ""}`,
      row.traceId,
    );
    await tx.audit("lead.synced", "lead", leadId, {
      crm: crm.kind,
      integration: crm.key,
      mappingVersion: crm.mappingVersion,
      crmId: out.person.ref.id,
      object: out.person.ref.object,
      action: out.person.action,
      organization: out.organization ? { id: out.organization.ref.id, action: out.organization.action } : null,
      match: m ? { band: m.band, score: m.score, source: m.source } : null,
      patchedFields: out.person.patched,
      replayed: out.replayed,
      localContact: local.contactId,
      // @relation(US-334, scope=range_start)
      // what else this push wrote (counts only; the history sentences read them)
      activity: out.activity ? (out.activity.updated ? "updated" : out.activity.replayed ? "kept" : "created") : null,
      // @relation(US-334, scope=range_end)
      notes: out.notes
        ? {
            created: out.notes.filter((n) => n.action === "created").length,
            updated: out.notes.filter((n) => n.action === "updated").length,
            deleted: out.notes.filter((n) => n.action === "deleted").length,
          }
        : null,
      deal: out.deal ? (out.deal.replayed ? "linked" : "created") : null,
      conflicts: out.conflicts?.length ?? 0,
      ownerSet: out.person.patched.some((f) => /owner/i.test(f)),
    });
    await tx.outbox("lead.synced", leadId, { leadId, crm: crm.kind });
    // A note entry changed while this push ran: push once more (journal: only the new note is written)
    const notesLate = built !== undefined && Number(before.notes_rev ?? 0) !== built.notesRev;
    // A correction (or owner change) that arrived while this push ran is pushed next
    const lateEdits = ((before.edited_fields ?? []) as string[]).filter(
      (f) => !(built?.edited ?? before.edited_fields ?? []).includes(f),
    );
    if (lateEdits.length && !(row.version !== undefined && now && now.version !== row.version)) {
      await tx.q("delete from crm_link where tenant_id = $1 and idem_key = any($2)", [
        tenantId,
        [`${leadId}:person`, `${leadId}:organization`],
      ]);
    }
    if ((notesLate || lateEdits.length) && !(row.version !== undefined && now && now.version !== row.version)) {
      await tx.q("update lead_sync set status = 'pending' where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
        tenantId,
        leadId,
      ]);
      await d.jobs.enqueue(
        tx.client,
        JOB_CRM_PUSH,
        { tenantId, leadId, traceId: row.traceId },
        { jobKey: `lead:${tenantId}:${leadId}`, queue: `lead:${tenantId}:${leadId}` },
      );
    }
    // A device (or badge/extraction) edit that landed while the CRM call ran is not in this push:
    // push again to the same record (version check).
    if (row.version !== undefined && now && now.version !== row.version) {
      const fresh = await getLead(tx.client, tenantId, leadId);
      if (fresh) {
        const before = row.lead.contact as Record<string, string | undefined>;
        const after = fresh.lead.contact as Record<string, string | undefined>;
        const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])]
          .filter((k) => (before[k] ?? "") !== (after[k] ?? ""))
          .sort();
        await logAttempt(
          tx,
          leadId,
          "info",
          `lead changed during the CRM push (v${row.version} -> v${now.version})`,
          row.traceId,
        );
        await requeueAfterEdit(d.jobs, tx, fresh.lead, row.traceId, changed);
      }
    }
  });
}

/** One lead through the sync. Returns normally on success, review hand-off and terminal errors. */
async function pushOne(d: JobDeps, p: JobPayload, ctx: JobContext, row: LeadRow, event: EventRow, crm: ResolvedCrm) {
  const tenantId = p.tenantId;
  const meter = new CallMeter();
  try {
    if (precheck(event, row.lead, await minimumLead(d.db, tenantId, row.lead)) === "account") {
      await pushAccount(d, tenantId, row, event, crm, meter, ctx);
      return;
    }
    const t = await thresholds(d.db, tenantId);
    const owner = `job:${ctx.jobId}`;
    const leaseMs = d.push?.leaseMs ?? LEASE_MS;
    const edited = await editedFields(d.db, tenantId, row.lead.id);
    let local: LocalResolution = await resolveLocal(d.db, tenantId, row.lead, crm.key, t, edited);
    if (!(await claimEntities(d.db, tenantId, local, owner, leaseMs))) {
      await reschedule(
        d,
        p,
        ctx,
        1_000 + Math.floor(Math.random() * 1_000),
        "another report of the same person or organization is being pushed",
      );
      return;
    }
    const journal = new PgStepJournal(d.db, tenantId, crm.key, owner, leaseMs);
    // heartbeat: the lead, entity and step leases live as long as the push runs
    const beat = heartbeat(d, () =>
      Promise.all([
        claimLease(d.db, tenantId, row.lead.id, owner, leaseMs),
        claimEntities(d.db, tenantId, local, owner, leaseMs),
        journal.renew(),
      ]),
    );
    try {
      // the winner may have linked the organization/person meanwhile: pick up its hints
      local = {
        ...local,
        hints: await d.db.read(tenantId, (q) => hintsOf(q, tenantId, crm.key, local.contactId, local.organizationId)),
      };
      const built = await withMeter(meter, () => buildRequest(d, tenantId, row, event, crm, local, edited));
      const out = await withMeter(meter, () =>
        syncLead(
          {
            connector: crm.connector,
            journal,
            mapping: crm.mapping,
            thresholds: t,
            ...(crm.schema ? { schema: crm.schema } : {}),
          },
          built.req,
        ),
      );
      if (out.status === "review") await handOffToReview(d, tenantId, row, crm, out, ctx.jobId);
      else await commitSynced(d, tenantId, row, crm, local, out, meter, ctx, built);
      log("info", out.status === "review" ? "crm push needs review" : "crm push ok", {
        leadId: row.lead.id,
        status: out.status,
        calls: meter.calls,
        crmMs: Math.round(meter.crmMs),
        rateLimitedMs: Math.round(meter.rateLimitedMs),
      });
    } finally {
      clearInterval(beat);
      await journal.release().catch(() => {});
      await releaseEntities(d.db, tenantId, local, owner);
    }
  } catch (e) {
    if (e instanceof ConnectorError && e.deferMs) {
      // not a failure: a step is held by another worker, or the CRM search index may still lag
      await reschedule(d, p, ctx, Math.round(e.deferMs + Math.random() * 500), `waiting (${e.code})`);
      return;
    }
    // @relation(US-337, scope=range_start)
    // A CRM outage (5xx, network, 401) is never a red row: quiet retry, then one incident
    const cause = outageCause(e);
    // @relation(US-337, scope=range_end)
    if (cause) {
      const ce = e as ConnectorError;
      const r = await onOutage(
        outageDeps(d),
        tenantId,
        row.lead.id,
        crm.key,
        cause,
        ce.code ?? (ce.status ? `HTTP_${ce.status}` : null),
        (tx, msg) => logAttempt(tx, row.lead.id, "info", msg, row.traceId),
      );
      if ("giveUp" in r) {
        await recordFailure(
          d,
          p,
          { ...ctx, lastAttempt: true },
          new ConnectorError(`${r.giveUp}: ${ce.message}`, false, ce.status, {
            code: ce.code ?? "CRM_LEAD_FAILING",
            details: ce.details,
          }),
          JOB_CRM_PUSH,
          crm.key,
        );
        return;
      }
      if (!r.paused)
        await reschedule(d, p, ctx, Math.round(r.retryInMs + Math.random() * 500), `CRM outage signal (${cause})`);
      return;
    }
    if (e instanceof ConnectorError && e.rateLimited && e.retryAfterMs) {
      // @relation(REQ-NF-003, scope=range_start)
      // CRM-side limit: not our failure, not an attempt. Excluded from and logged.
      // jitter spreads the waiting reports so they do not come back as one herd; the whole wait is CRM time
      const delay = Math.round(e.retryAfterMs * (1 + Math.random()));
      // @relation(REQ-NF-003, scope=range_end)
      await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), (tx) =>
        tx.q(
          "update sync_latency set rate_limited_ms = coalesce(rate_limited_ms, 0) + $3 where tenant_id = $1 and lead_id = $2",
          [tenantId, row.lead.id, Math.round(delay + meter.rateLimitedMs)],
        ),
      );
      await reschedule(d, p, ctx, delay, `CRM rate limit (${e.code ?? e.status})`);
      return;
    }
    await recordFailure(d, p, ctx, e, JOB_CRM_PUSH, crm.key);
  }
}

// @relation(US-206-AC2, scope=range_start)
/**
 * A conversation without a person. The SDK's account path looks the company up (never creates
 * it), writes the activity and the shared note entries on the matching account (journal: 0 duplicates on retry), or
 * answers "unmatched": the conversation stays CSV-only (lead_sync 'csv_only', final, not an error). No local contact,
 * no person record, no consent field (there is no person to ask: no consent or notice step), no deal. A
 * review-band account match goes to the review queue like every dedupe; "create" there means "no account" = CSV-only.
 */
async function pushAccount(
  d: JobDeps,
  tenantId: string,
  row: LeadRow,
  event: EventRow,
  crm: ResolvedCrm,
  meter: CallMeter,
  ctx: JobContext,
) {
  const leadId = row.lead.id;
  const t = await thresholds(d.db, tenantId);
  const owner = `job:${ctx.jobId}`;
  const leaseMs = d.push?.leaseMs ?? LEASE_MS;
  const loaded = await d.db.read(tenantId, async (q) => ({
    conv: await loadConversation(q, tenantId, leadId),
    notes: await loadNotes(q, tenantId, leadId),
    notesRev: Number(
      (
        await q.query("select notes_rev from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
          tenantId,
          leadId,
        ])
      ).rows[0]?.notes_rev ?? 0,
    ),
  }));
  // permitted = false: a person-less conversation carries no consent (the activity says "no")
  const lead = toCanonical(event, row.lead, false, loaded.conv);
  const req: SyncRequest = {
    key: leadId,
    lead,
    decisions: await decisionsFor(d.db, tenantId, row.lead, crm.key),
    notes: noteRequests(loaded.notes),
  };
  const journal = new PgStepJournal(d.db, tenantId, crm.key, owner, leaseMs);
  const beat = heartbeat(d, () => Promise.all([claimLease(d.db, tenantId, leadId, owner, leaseMs), journal.renew()]));
  let out: AccountOutcome;
  try {
    out = await withMeter(meter, () =>
      syncAccount(
        {
          connector: crm.connector,
          journal,
          mapping: crm.mapping,
          thresholds: t,
          ...(crm.schema ? { schema: crm.schema } : {}),
        },
        req,
      ),
    );
  } finally {
    clearInterval(beat);
    await journal.release().catch(() => {});
  }
  if (out.status === "review") return handOffToReview(d, tenantId, row, crm, out, ctx.jobId);
  await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), async (tx) => {
    const now = (await tx.q("select version from lead where tenant_id = $1 and id = $2 for update", [tenantId, leadId]))
      .rows[0] as { version: number } | undefined;
    const before =
      (
        await tx.q(
          "select incident_id, notes_rev from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' for update",
          [tenantId, leadId],
        )
      ).rows[0] ?? {};
    if (out.status === "unmatched") {
      const reason = CSV_ONLY_REASON(out.reason);
      await tx.q(
        `update lead_sync set status = 'csv_only', crm_id = null, action = null, crm_object = null, reason = $3, integration_key = $4, attempts = 0, error_code = null, error_detail = null,
           edited_fields = null, force_fields = null, field_overrides = null, incident_id = null, outage_attempts = 0, outage_since = null, updated_at = now()
         where tenant_id = $1 and lead_id = $2 and target = 'crm'`,
        [tenantId, leadId, reason, crm.key],
      );
      await logAttempt(tx, leadId, "info", `conversation without a person: ${out.reason}; stays CSV-only`, row.traceId);
      await tx.audit("lead.csv_only", "lead", leadId, { crm: crm.kind, integration: crm.key, reason: out.reason });
    } else {
      const org = out.organization;
      await tx.q(
        `update lead_sync set status = 'synced', crm_id = null, action = 'updated', crm_object = $3, reason = null, integration_key = $4, attempts = 0, error_code = null, error_detail = null,
           edited_fields = null, force_fields = null, field_overrides = null, incident_id = null, outage_attempts = 0, outage_since = null, updated_at = now()
         where tenant_id = $1 and lead_id = $2 and target = 'crm'`,
        [tenantId, leadId, org.ref.object, crm.key],
      );
      await recordNotes(tx, crm.key, { status: "synced", person: org, notes: out.notes ?? [], replayed: out.replayed });
      await tx.q(
        "update lead set status = 'synced', ocr_text = null, updated_at = now() where tenant_id = $1 and id = $2",
        [tenantId, leadId],
      );
      if (!org.replayed) {
        await tx.q(
          "insert into match_decision (tenant_id, lead_id, source, role, integration_key, candidate, score, band, decided_by, decision, reason, actor) values ($1, $2, 'crm', 'organization', $3, $4, $5, $6, 'auto', 'link', $7, 'system:crm-push')",
          [
            tenantId,
            leadId,
            crm.key,
            org.ref,
            org.match?.score ?? null,
            org.match?.band ?? null,
            org.match ? `${org.match.source}: ${org.match.explanation}` : null,
          ],
        );
      }
      await logAttempt(
        tx,
        leadId,
        "ok",
        out.replayed
          ? `already on ${crm.kind} account ${org.ref.object} ${org.ref.id} (idempotent replay)`
          : `conversation without a person: activity on ${crm.kind} account ${org.ref.object} ${org.ref.id}; complemented=[${org.patched.join(", ")}]; calls=${meter.calls}`,
        row.traceId,
      );
      await tx.audit("lead.synced", "lead", leadId, {
        crm: crm.kind,
        integration: crm.key,
        mappingVersion: crm.mappingVersion,
        accountOnly: true,
        crmId: null,
        object: org.ref.object,
        organization: { id: org.ref.id, action: "updated" },
        match: org.match ? { band: org.match.band, score: org.match.score, source: org.match.source } : null,
        patchedFields: org.patched,
        replayed: out.replayed,
        activity: out.activity ? (out.activity.updated ? "updated" : out.activity.replayed ? "kept" : "created") : null,
        notes: out.notes
          ? {
              created: out.notes.filter((n) => n.action === "created").length,
              updated: out.notes.filter((n) => n.action === "updated").length,
              deleted: out.notes.filter((n) => n.action === "deleted").length,
            }
          : null,
        deal: null,
        conflicts: 0,
        ownerSet: false,
      });
      await tx.outbox("lead.synced", leadId, { leadId, crm: crm.kind });
    }
    await tx.q(
      "update sync_latency set synced_at = coalesce(synced_at, now()), integration_key = $3, crm_ms = coalesce(crm_ms, 0) + $4, rate_limited_ms = coalesce(rate_limited_ms, 0) + $5, calls = coalesce(calls, 0) + $6, attempts = $7 where tenant_id = $1 and lead_id = $2",
      [tenantId, leadId, crm.key, Math.round(meter.crmMs), Math.round(meter.rateLimitedMs), meter.calls, ctx.attempt],
    );
    if (before.incident_id)
      await tx.q("update crm_incident set sent_after = sent_after + 1 where tenant_id = $1 and id = $2", [
        tenantId,
        before.incident_id,
      ]);
    await onHealthy(tx, d.jobs, crm.key);
    const changed = row.version !== undefined && now && now.version !== row.version;
    // A note entry changed while this push ran: once more (journal: only the new note is written)
    if (out.status === "account" && !changed && Number(before.notes_rev ?? 0) !== loaded.notesRev) {
      await tx.q("update lead_sync set status = 'pending' where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
        tenantId,
        leadId,
      ]);
      await d.jobs.enqueue(
        tx.client,
        JOB_CRM_PUSH,
        { tenantId, leadId, traceId: row.traceId },
        { jobKey: `lead:${tenantId}:${leadId}`, queue: `lead:${tenantId}:${leadId}` },
      );
    }
    // an edit that landed during the CRM call (e.g. the visitor's e-mail) is pushed next
    if (changed) {
      const fresh = await getLead(tx.client, tenantId, leadId);
      if (fresh) {
        await logAttempt(
          tx,
          leadId,
          "info",
          `lead changed during the CRM push (v${row.version} -> v${now!.version})`,
          row.traceId,
        );
        await requeueAfterEdit(d.jobs, tx, fresh.lead, row.traceId, []);
      }
    }
  });
}
// @relation(US-206-AC2, scope=range_end)

/** a shorter outage threshold for device tests (dev only; production keeps the 2-minute default) */
export function incidentFromEnv(env: Record<string, string | undefined> = process.env): Pick<JobDeps, "incident"> {
  const ms = Number(env.CRM_INCIDENT_THRESHOLD_MS);
  if (env.NODE_ENV === "production" || !Number.isFinite(ms) || ms <= 0) return {};
  return {
    incident: {
      thresholdMs: ms,
      probeMs: Math.max(500, Math.round(ms / 3)),
      retryMs: Math.max(300, Math.round(ms / 5)),
    },
  };
}

export const incidentConfig = (d: Pick<JobDeps, "incident">): IncidentConfig => ({
  ...INCIDENT_DEFAULTS,
  ...d.incident,
});
const outageDeps = (d: JobDeps): OutageDeps => ({
  db: d.db,
  jobs: d.jobs,
  incident: incidentConfig(d),
  ...(d.mail ? { mail: d.mail } : {}),
  ...(d.mailFrom ? { mailFrom: d.mailFrom } : {}),
  ...(d.consoleUrl ? { consoleUrl: d.consoleUrl } : {}),
});

// @relation(US-205b, scope=range_start)
/**
 * One conversation as a sync request: canonical lead with rating, type, intention and
 * owner (+ the owner's CRM user id), every note entry, the deal of this person and intention, the
 * human decisions, the entity hints and the guard of corrected fields.
 */
export interface BuiltRequest {
  req: SyncRequest;
  /** the note counter the push loaded (commitSynced pushes again when it moved) */
  notesRev: number;
  /** why the routed owner could not be written as CRM owner */
  ownerWarning?: string;
  /** the corrected fields this push carried (a correction that arrives meanwhile stays for the next push) */
  edited: string[];
}
// @relation(US-205b, scope=range_end)

async function buildRequest(
  d: JobDeps,
  tenantId: string,
  row: LeadRow,
  event: EventRow,
  crm: ResolvedCrm,
  local: LocalResolution,
  edited: readonly string[],
): Promise<BuiltRequest> {
  const leadId = row.lead.id;
  // one snapshot: the notes and their counter
  const loaded = await d.db.read(tenantId, async (q) => ({
    conv: await loadConversation(q, tenantId, leadId),
    notes: await loadNotes(q, tenantId, leadId),
    sync:
      (
        await q.query(
          "select force_fields, field_overrides, notes_rev from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'",
          [tenantId, leadId],
        )
      ).rows[0] ?? {},
  }));
  const decisions = await decisionsFor(d.db, tenantId, row.lead, crm.key);
  const permitted = await marketingPermission(d.db, tenantId, leadId);
  const owner = await ownerCrmId(crm.connector, loaded.conv.ownerEmail);
  const lead = toCanonical(event, row.lead, permitted, {
    ...loaded.conv,
    ...(owner.id ? { ownerCrmId: owner.id } : {}),
  });
  const force: string[] = loaded.sync.force_fields ?? [];
  // corrections (and '@owner') are guarded overwrites; forced targets ("use correction") are not
  const overwrite = overwriteTargets(crm.mapping, [
    ...new Set([...edited, ...force.flatMap((t) => fieldsOfTarget(crm.mapping)(t))]),
  ]);
  const forceBy = force.length
    ? Object.fromEntries(
        crm.mapping.objects.map((o) => [o.role, o.fields.filter((f) => force.includes(f.target)).map((f) => f.target)]),
      )
    : undefined;
  const deal = dealRequest(crm.mapping, lead, local.contactId);
  const req: SyncRequest = {
    key: leadId,
    lead,
    ...(loaded.sync.field_overrides ? { fieldOverrides: loaded.sync.field_overrides } : {}),
    decisions,
    hints: local.hints,
    entityKeys: entityKeys(local),
    ...(overwrite ? { overwrite } : {}),
    ...(forceBy ? { force: forceBy } : {}),
    written: writtenLookup(d.db, tenantId, crm.key),
    hash: hashFor(d, tenantId),
    notes: noteRequests(loaded.notes),
    ...(deal ? { deal } : {}),
  };
  return {
    req,
    notesRev: Number(loaded.sync.notes_rev ?? 0),
    edited: [...edited],
    ...(owner.warning ? { ownerWarning: owner.warning } : {}),
  };
}

/** written-value hashes are keyed per workspace */
const hashFor = (d: Pick<JobDeps, "hashSecret">, tenantId: string) => keyedHash(tenantHashKey(d.hashSecret, tenantId));

function heartbeat(d: JobDeps, renew: () => Promise<unknown>) {
  return setInterval(() => void renew().catch(() => {}), d.push?.heartbeatMs ?? 15_000);
}

async function editedFields(db: Db, tenantId: string, leadId: string): Promise<string[]> {
  return (
    (
      await db.read(tenantId, (q) =>
        q.query("select edited_fields from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
          tenantId,
          leadId,
        ]),
      )
    ).rows[0]?.edited_fields ?? []
  );
}

/** remote targets of the contact fields an admin edited: their value wins over the CRM's */
function overwriteTargets(mapping: MappingDoc, edited: readonly string[]): SyncRequest["overwrite"] {
  if (!edited.length) return undefined;
  const out: Record<string, string[]> = {};
  // '@owner': the owner changed after the push; the owner field is a guarded correction too
  for (const o of mapping.objects)
    out[o.role] = o.fields
      .filter((f) =>
        edited.some((e) => f.source === `contact.${e}` || (e === "@owner" && f.source === "lead.ownerCrmId")),
      )
      .map((f) => f.target);
  return out;
}

async function syncStatus(db: Db, tenantId: string, leadId: string) {
  return (
    await db.read(tenantId, (q) =>
      q.query("select status from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [
        tenantId,
        leadId,
      ]),
    )
  ).rows[0]?.status as string | undefined;
}

/** a cheap authenticated read: a record that does not exist (null) is a healthy answer */
export async function probeCrm(crm: ResolvedCrm) {
  const om = crm.mapping.objects.find((o) => o.role === "person")!;
  await crm.connector.get(om.object, crm.kind === "salesforce" ? "000000000000000AAA" : "0", [
    om.fields[0]?.target ?? "id",
  ]);
}

export function registerJobs(d: JobDeps) {
  const wrap = (name: string, fn: (p: JobPayload, ctx: JobContext) => Promise<void>) =>
    d.jobs.register(name, (p, ctx) =>
      als.run({ tenantId: p.tenantId, traceId: p.traceId, jobId: ctx.jobId }, () => fn(p, ctx)),
    );

  // Offline card scans (image, no fields) and non-authoritative sync results: extract once (backfill).
  wrap(JOB_EXTRACT, async (p, ctx) => {
    const { tenantId, leadId, traceId } = p as Required<JobPayload>;
    const row = await d.db.read(tenantId, (q) => getLead(q, tenantId, leadId!));
    if (!row) return;
    const prior = await d.db.read(tenantId, (q) => latestRun(q, tenantId, leadId!));
    const rerun = prior?.trigger === "api" && !prior.authoritative;
    if ((row.extractionAttempts ?? 0) > 0 || !row.lead.cardImage || (!needsExtraction(row.lead) && !rerun)) {
      await d.db.command(system(JOB_EXTRACT, tenantId, ctx.jobId), (tx) =>
        enqueueSync(d.jobs, tx, row.lead, row.traceId),
      );
      return;
    }
    const key = tenantHashKey(d.hashSecret, tenantId);
    try {
      const tenant = (await d.db.read(tenantId, (q) => getTenant(q, tenantId)))!;
      // @relation(REQ-NF-004, scope=range_start)
      // Queue latency: server receive -> extraction start (burst: authoritative <= 30 s).
      const queueMs = row.receivedAt ? Math.max(0, Date.now() - Date.parse(row.receivedAt)) : undefined;
      // @relation(REQ-NF-004, scope=range_end)
      const r = await d.extractor.extract(
        // Device OCR and locale reach the backfill too: evidence check, detector, phone country.
        { image: dataUrlParts(row.lead.cardImage!), ocrText: row.lead.ocrText, locale: row.lead.locale },
        { tenant: { id: tenantId, residency: tenant.residency, nonEuOptIn: tenant.nonEuOptIn }, hashKey: key },
        { callTimeoutMs: d.extractCallTimeoutMs ?? 30_000 },
      );
      await d.db.command(system(JOB_EXTRACT, tenantId, ctx.jobId), async (tx) => {
        // Re-read under a row lock: a device edit that landed during the LLM call must survive.
        // Exactly one backfill per lead, checked again under the lock.
        const cur = (
          await tx.q(
            "select contact, field_hlc, captured_at, extraction_attempts from lead where tenant_id = $1 and id = $2 and deleted_at is null for update",
            [tenantId, leadId],
          )
        ).rows[0];
        if (!cur || (cur.extraction_attempts ?? 0) > 0) return;
        const { contact, clocks, filled } = mergeExtraction(
          cur.contact ?? {},
          cur.field_hlc ?? {},
          new Date(cur.captured_at).toISOString(),
          r,
          rerun ? prior : null,
          key,
        );
        await tx.q(
          "update lead set contact = $3, field_hlc = $4, status = case when status = 'captured' then 'enriched' else status end, extraction_attempts = extraction_attempts + 1, updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [tenantId, leadId, contact, clocks],
        );
        await insertExtractionRun(tx, {
          id: randomUUID(),
          leadId: leadId!,
          trigger: "backfill",
          result: r,
          queueMs,
          hashKey: key,
        });
        await logAttempt(
          tx,
          leadId!,
          "info",
          `backfill extraction via ${r.model} (${r.provenance.route}) in ${r.ms} ms${queueMs !== undefined ? `, ${queueMs} ms after receipt` : ""}${r.needsReview.length ? `; review: ${r.needsReview.join(", ")}` : ""}`,
          traceId,
        );
        await tx.audit("lead.extracted", "lead", leadId!, {
          fields: Object.keys(r.fields).sort(),
          filled: filled.sort(),
          provenance: r.provenance,
          fallbackUsed: r.fallbackUsed,
          needsReview: r.needsReview,
          rerun,
        });
        // the fresh row: a device may have completed, un-completed or edited the lead meanwhile
        const fresh = await getLead(tx.client, tenantId, leadId!);
        if (fresh?.lead.completedAt) await enqueueSync(d.jobs, tx, fresh.lead, traceId);
      });
      log("info", "extraction", {
        trigger: "backfill",
        leadId,
        model: r.model,
        fallback: r.fallbackUsed,
        extractMs: r.timings.totalMs,
        queueMs,
        needsReview: r.needsReview.length,
        costUsd: r.costUsd,
      });
    } catch (e) {
      await recordFailure(d, p, ctx, e, JOB_EXTRACT);
    }
  });

  wrap(JOB_CRM_PUSH, async (p, ctx) => {
    const { tenantId, leadId } = p as Required<JobPayload>;
    const loaded = await d.db.read(tenantId, async (q) => {
      const row = await getLead(q, tenantId, leadId!);
      if (!row) return null;
      return { row, sync: await getSync(q, tenantId, leadId!), event: (await getEvent(q, tenantId, row.eventId))! };
    });
    // @relation(US-206-AC2, scope=range_start)
    // synced: idempotent no-op. review: waits for a human decision (the decision re-enqueues).
    // csv_only: final; an edit sets it pending again (sync/apply.ts)
    if (
      !loaded ||
      !loaded.row.lead.completedAt ||
      loaded.sync.status === "synced" ||
      loaded.sync.status === "csv_only" ||
      (await syncStatus(d.db, tenantId, leadId!)) === "review"
    )
      return;
    // @relation(US-206-AC2, scope=range_end)
    // A lead held for review (or discarded) is never pushed by a job queued before the hold.
    if (loaded.row.status === "needs_review" || loaded.row.status === "discarded") return;
    // no active event pass (after the trial allowance): the lead is kept and waits for the pass
    if (d.licence) {
      const gate = await d.licence(d.db, tenantId, loaded.row.eventId, leadId!);
      if (!gate.ok) {
        await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), async (tx) => {
          await tx.q(
            "update lead_sync set reason = $3 where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'pending'",
            [tenantId, leadId, gate.reason],
          );
          await logAttempt(tx, leadId!, "info", `${gate.reason}; the lead is stored and waits`, p.traceId);
        });
        return;
      }
    }
    const crm = await d.crm.resolve(tenantId);
    if (!crm) {
      // no CRM connected yet. The lead waits (CSV export works); connecting runs a backfill.
      await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), async (tx) => {
        await tx.q(
          "update lead_sync set reason = 'waiting for a CRM connection' where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'pending'",
          [tenantId, leadId],
        );
        await logAttempt(tx, leadId!, "info", "no CRM connected; the lead waits for the CRM backfill", p.traceId);
      });
      return;
    }
    if ("blocked" in crm) {
      await d.db.command(system(JOB_CRM_PUSH, tenantId, ctx.jobId), async (tx) => {
        await tx.q(
          "update lead_sync set reason = $3 where tenant_id = $1 and lead_id = $2 and target = 'crm' and status = 'pending'",
          [tenantId, leadId, crm.blocked],
        );
        await logAttempt(tx, leadId!, "info", `${crm.blocked}; the lead waits`, p.traceId);
      });
      return;
    }
    const owner = `job:${ctx.jobId}`;
    if (!(await claimLease(d.db, tenantId, leadId!, owner, d.push?.leaseMs ?? LEASE_MS))) {
      await reschedule(d, p, ctx, 5_000, "lead is being pushed by another worker");
      return;
    }
    try {
      await pushOne(d, p, ctx, loaded.row, loaded.event, crm);
    } finally {
      await releaseLease(d.db, tenantId, leadId!, owner);
    }
  });

  // @relation(US-337, scope=range_start)
  // While an incident is open, probe the CRM; the first answer closes it and drains
  wrap(JOB_CRM_PROBE, async (p, ctx) => {
    const tenantId = p.tenantId;
    const open = (
      await d.db.read(tenantId, (q) =>
        q.query("select id from crm_incident where tenant_id = $1 and closed_at is null limit 1", [tenantId]),
      )
    ).rows[0] as { id: string } | undefined;
    if (!open) return;
    const crm = await d.crm.resolve(tenantId);
    if (!crm || "blocked" in crm) return void (await scheduleProbe(outageDeps(d), tenantId, open.id));
    try {
      await probeCrm(crm);
    } catch (e) {
      // a rate limit or any other unclear answer is no proof of health
      if (
        outageCause(e) ||
        (e instanceof ConnectorError && (e.rateLimited || e.status === 429 || e.status === 403)) ||
        !(e instanceof ConnectorError)
      ) {
        log("info", "crm probe: still down", { code: (e as ConnectorError).code ?? null });
        return void (await scheduleProbe(outageDeps(d), tenantId, open.id));
      }
      // any other answer (404, validation) means the CRM is reachable again
    }
    await d.db.command(system(JOB_CRM_PROBE, tenantId, ctx.jobId), (tx) => onHealthy(tx, d.jobs, crm.key));
  });
  // @relation(US-337, scope=range_end)

  registerRoutingJobs({
    db: d.db,
    jobs: d.jobs,
    ...(d.mail ? { mail: d.mail } : {}),
    ...(d.mailFrom ? { mailFrom: d.mailFrom } : {}),
    ...(d.consoleUrl ? { consoleUrl: d.consoleUrl } : {}),
    ...(d.digestCron !== undefined ? { digestCron: d.digestCron } : {}),
  });

  // The backfill after connecting a CRM and the error queue's "retry all": push waiting leads in batches (HubSpot batch
  // API, Salesforce sObject Collections). Leads that need review or fail continue on the per-lead path.
  wrap(JOB_CRM_BACKFILL, async (p, ctx) => {
    const tenantId = p.tenantId;
    const crm = await d.crm.resolve(tenantId);
    if (!crm || "blocked" in crm) return;
    const owner = `backfill:${ctx.jobId}`;
    const leaseMs = d.push?.leaseMs ?? LEASE_MS;
    // waiting leads, and errors whose retries are used up (a lead still retrying belongs to its own job)
    const rows = await d.db.read(tenantId, (q) =>
      q.query(
        `select l.id from lead l join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
         where l.tenant_id = $1 and l.deleted_at is null and l.completed_at is not null
           and (($2::text is null and s.status = 'pending') or (s.status = 'error' and s.attempts >= 6))
           -- held, discarded or still waiting for its one extraction: these follow the per-lead path
           and l.status not in ('needs_review', 'discarded')
           and not (l.card_image is not null and l.extraction_attempts = 0 and (
             (coalesce(l.contact ->> 'lastName', '') = '' and coalesce(l.contact ->> 'email', '') = '')
             or exists (select 1 from extraction_run r where r.tenant_id = l.tenant_id and r.lead_id = l.id and r.trigger = 'api' and not r.authoritative)))
         order by l.completed_at limit 1000`,
        [tenantId, p.scope === "errors" ? "error" : null],
      ),
    );
    const t = await thresholds(d.db, tenantId);
    const journal = new PgStepJournal(d.db, tenantId, crm.key, owner, leaseMs);
    const chunkSize = crm.connector.batch?.maxBatch ?? 100;
    let synced = 0;
    let pushed = 0;
    const meter = new CallMeter();
    // leases are claimed per chunk, right before the chunk is pushed, and kept alive by a heartbeat
    for (let c = 0; c < rows.rows.length; c += chunkSize) {
      const items: { req: SyncRequest; row: LeadRow; local: LocalResolution; built: BuiltRequest }[] = [];
      const beat = heartbeat(d, async () => {
        await journal.renew();
        for (const it of items)
          await Promise.all([
            claimLease(d.db, tenantId, it.req.key, owner, leaseMs),
            claimEntities(d.db, tenantId, it.local, owner, leaseMs),
          ]);
      });
      try {
        for (const { id } of rows.rows.slice(c, c + chunkSize)) {
          if (!(await claimLease(d.db, tenantId, id, owner, leaseMs))) continue;
          const got = await d.db.read(tenantId, async (q) => {
            const row = await getLead(q, tenantId, id);
            return row ? { row, event: (await getEvent(q, tenantId, row.eventId))! } : null;
          });
          if (!got) {
            await releaseLease(d.db, tenantId, id, owner);
            continue;
          }
          // leads of events without a pass keep waiting (the per-lead path records the reason)
          if (d.licence && !(await d.licence(d.db, tenantId, got.row.eventId, id)).ok) {
            await releaseLease(d.db, tenantId, id, owner);
            continue;
          }
          try {
            // @relation(US-206-AC2, scope=range_start)
            // A conversation without a person takes the per-lead account path
            if (precheck(got.event, got.row.lead, await minimumLead(d.db, tenantId, got.row.lead)) === "account")
              throw new Error("account-only conversation");
            // @relation(US-206-AC2, scope=range_end)
            const edited = await editedFields(d.db, tenantId, id);
            const local = await resolveLocal(d.db, tenantId, got.row.lead, crm.key, t, edited);
            if (!(await claimEntities(d.db, tenantId, local, owner, leaseMs))) throw new Error("entity lease taken");
            const built = await buildRequest(d, tenantId, got.row, got.event, crm, local, edited);
            items.push({ row: got.row, local, req: built.req, built });
          } catch {
            await releaseLease(d.db, tenantId, id, owner);
            // the per-lead path records the reason in the error queue
            await d.db.command(system(JOB_CRM_BACKFILL, tenantId, ctx.jobId), (tx) =>
              enqueueSync(d.jobs, tx, got.row.lead, got.row.traceId),
            );
          }
        }
        pushed += items.length;
        const results = await withMeter(meter, () =>
          syncMany(
            {
              connector: crm.connector,
              journal,
              mapping: crm.mapping,
              thresholds: t,
              ...(crm.schema ? { schema: crm.schema } : {}),
            },
            items.map((x) => x.req),
          ),
        );
        for (const [i, r] of results.entries()) {
          const it = items[i]!;
          if ("outcome" in r && r.outcome.status === "synced") {
            await commitSynced(d, tenantId, it.row, crm, it.local, r.outcome, new CallMeter(), ctx, it.built);
            synced++;
          } else if ("outcome" in r && r.outcome.status === "review")
            await handOffToReview(d, tenantId, it.row, crm, r.outcome, ctx.jobId);
          else
            await d.db.command(system(JOB_CRM_BACKFILL, tenantId, ctx.jobId), (tx) =>
              enqueueSync(d.jobs, tx, it.row.lead, it.row.traceId),
            ); // retry singly
        }
      } finally {
        clearInterval(beat);
        await journal.release().catch(() => {});
        for (const it of items) {
          await releaseEntities(d.db, tenantId, it.local, owner);
          await releaseLease(d.db, tenantId, it.req.key, owner);
        }
      }
    }
    await d.db.command(system(JOB_CRM_BACKFILL, tenantId, ctx.jobId), (tx) =>
      tx.audit("crm.backfill_ran", "integration", crm.key, {
        candidates: rows.rowCount,
        pushed,
        synced,
        calls: meter.calls,
      }),
    );
    log("info", "crm backfill done", { candidates: rows.rowCount, synced, calls: meter.calls });
  });
}

// ---------------------------------------------------------------- the card image sealed at rest after the push
export const CARD_PURPOSE = "lead.card_image";
type Sealer = {
  seal(tenantId: string, purpose: string, id: string, value: unknown, q?: any): Promise<Buffer>;
  open<T>(tenantId: string, purpose: string, id: string, sealed: Buffer, q?: any): Promise<T>;
};

/** Moves a plaintext card image into `card_image_sealed` (inside the caller's transaction). */
export async function sealCardImage(keyring: Sealer, tx: Tx, leadId: string) {
  const t = tx.ctx.tenantId;
  const img = (await tx.q("select card_image from lead where tenant_id = $1 and id = $2", [t, leadId])).rows[0]
    ?.card_image as string | null | undefined;
  if (!img) return;
  const sealed = await keyring.seal(t, CARD_PURPOSE, leadId, img, tx.client);
  await tx.q("update lead set card_image = null, card_image_sealed = $3 where tenant_id = $1 and id = $2", [
    t,
    leadId,
    sealed,
  ]);
}

/** The card image of a lead: the plaintext before the push, else the sealed copy opened (null when none). */
export async function readCardImage(
  keyring: Sealer,
  q: { query(sql: string, params?: unknown[]): Promise<{ rows: any[] }> },
  tenantId: string,
  leadId: string,
): Promise<string | null> {
  const r = (
    await q.query("select card_image, card_image_sealed from lead where tenant_id = $1 and id = $2", [tenantId, leadId])
  ).rows[0];
  if (!r) return null;
  if (r.card_image) return r.card_image as string;
  return r.card_image_sealed
    ? keyring.open<string>(tenantId, CARD_PURPOSE, leadId, r.card_image_sealed as Buffer)
    : null;
}
