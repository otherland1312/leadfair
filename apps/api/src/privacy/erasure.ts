// @relation(REQ-F-102, scope=file)
// Data-subject access and erasure (SPEC-24). Erasure = hard delete / scrub of every
// personal value (inventory: pii.ts) + a lead tombstone (deleted_at, so devices drop their copy via
// sync) + a keyed suppression hash + an audit entry without values. Records leadfair created in the
// CRM are erased by a queued job per record (HubSpot GDPR delete, Salesforce REST DELETE); records
// that existed in the CRM before (matched, only complemented) are the customer's and are logged as
// skipped_existing. CSV exports already handed out are the customer's copy (logged as such).
import { createHmac } from "node:crypto";
import type { Queryable, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { eraseLeadCrmData } from "../crm/erasure.ts";
import { eraseExtractionRuns } from "../repo.ts";
import { exportConversationData } from "../sync/privacy.ts";
import { exportImportData } from "../import/privacy.ts";
import { exportDraftData } from "../drafts/privacy.ts";
import { DEFAULT_NOTICE_VERSION, DEFAULT_NOTICES, type Lang, type Purpose } from "./notices.ts";
import { templateFor } from "../crm/resolver.ts";

/** the person object of a kind's default template (old sync rows without a stored object) */
function personObject(kind: string): string {
  try {
    return templateFor(kind).objects.find((o) => o.role === "person")?.object ?? "contacts";
  } catch {
    return "contacts";
  }
}

export const JOB_CRM_ERASE = "privacy.crm_erase";

export const normEmail = (v: string) => v.trim().toLowerCase();
export const normPhone = (v: string) => {
  const d = v.replace(/[^\d+]/g, "");
  return d.startsWith("00") ? `+${d.slice(2)}` : d;
};
/** keyed (per-tenant HMAC) hash of a normalised e-mail or phone: suppression + DSAR records */
export const subjectHash = (hashKey: string, kind: "email" | "phone", v: string) =>
  createHmac("sha256", hashKey)
    .update(`${kind}:${kind === "email" ? normEmail(v) : normPhone(v)}`)
    .digest("hex");

export type Lookup = { email: string } | { phone: string } | { name: string } | { leadIds: string[] };

export interface Candidate {
  leadId: string;
  eventId: string;
  eventName: string;
  capturedAt: string;
  name: string;
  company: string | null;
  email: string | null;
}

/** Leads (not erased) that belong to the subject. Name search returns candidates for the admin to pick. */
export async function findLeads(q: Queryable, tenantId: string, l: Lookup, limit = 200): Promise<Candidate[]> {
  let where: string;
  let param: unknown;
  if ("email" in l) {
    where = `(lower(trim(l.contact ->> 'email')) = $2 or exists (select 1 from lead_entity le join contact c on c.tenant_id = le.tenant_id and c.id = le.contact_id
               where le.tenant_id = l.tenant_id and le.lead_id = l.id and lower(trim(c.fields ->> 'email')) = $2))`;
    param = normEmail(l.email);
  } else if ("phone" in l) {
    where = `(regexp_replace(coalesce(l.contact ->> 'phone', ''), '[^0-9+]', '', 'g') = $2 or regexp_replace(coalesce(l.contact ->> 'mobile', ''), '[^0-9+]', '', 'g') = $2)`;
    param = normPhone(l.phone);
  } else if ("name" in l) {
    where = `(trim(coalesce(l.contact ->> 'firstName', '') || ' ' || coalesce(l.contact ->> 'lastName', '')) ilike $2 or (l.contact ->> 'lastName') ilike $2)`;
    param = `%${l.name.trim().replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  } else {
    where = "l.id = any($2::uuid[])";
    param = l.leadIds;
  }
  const r = await q.query(
    `select l.id, l.event_id, e.name as event_name, l.captured_at, l.contact from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
     where l.tenant_id = $1 and l.erased_at is null and ${where} order by l.captured_at desc limit ${Math.min(500, Math.max(1, limit))}`,
    [tenantId, param],
  );
  return r.rows.map((x) => ({
    leadId: x.id,
    eventId: x.event_id,
    eventName: x.event_name,
    capturedAt: new Date(x.captured_at).toISOString(),
    name: [x.contact?.firstName, x.contact?.lastName].filter(Boolean).join(" "),
    company: x.contact?.company ?? null,
    email: x.contact?.email ?? null,
  }));
}

/**
 * Art. 15 export: everything stored about the subject's leads, machine-readable (JSON). Every
 * "subject" table of the PII inventory names its section here (pii.ts `export`; checked by a test).
 */
export async function exportSubject(
  q: Queryable,
  tenantId: string,
  leadIds: string[],
  hashKey?: string,
  keyring?: { open<T>(tenantId: string, purpose: string, id: string, sealed: Buffer): Promise<T> },
) {
  const t = tenantId;
  const leads = (
    await q.query(
      `select l.id, l.event_id, e.name as event_name, l.status, l.source, l.contact, l.answers, l.consent, l.notes, l.captured_by, l.captured_at, l.completed_at,
            l.score, l.raw_qr, l.locale, l.card_image, l.card_image_sealed, l.ocr_text,
            -- conversation fields about the subject (gut rating, contact type, topic, language, owner)
            l.rating, l.contact_type, l.intention, l.visitor_language, l.owner_label, l.person_id,
            s.status as crm_status, s.crm_object, s.crm_id, s.updated_at as crm_synced_at
     from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
     left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm'
     where l.tenant_id = $1 and l.id = any($2::uuid[]) and l.erased_at is null order by l.captured_at`,
      [t, leadIds],
    )
  ).rows;
  const ids = leads.map((l) => l.id);
  const many = async (sql: string) => (await q.query(sql, [t, ids])).rows;
  const contacts =
    await many(`select c.id, c.fields, c.created_at, c.updated_at, o.name as organization, o.domain, o.fields as organization_fields
     from contact c left join organization o on o.tenant_id = c.tenant_id and o.id = c.organization_id
     where c.tenant_id = $1 and c.id in (select contact_id from lead_entity where tenant_id = $1 and lead_id = any($2::uuid[]))`);
  const consentRecords = await many(
    "select lead_id, purpose, legal_basis, notice_version, notice_id, text_version_id, language, method, recorded_by, has_signature, given_at, recorded_at, withdrawn_at, at_capture, " +
      "doi_status, doi_cycle, doi_sent_at, doi_reminded_at, doi_expires_at, doi_mail_language, doi_language, doi_version, doi_confirmed_at, doi_ip, doi_declined_at from consent_record where tenant_id = $1 and lead_id = any($2::uuid[]) order by given_at",
  );
  // the notice texts the visitor agreed to (published versions, or the built-in default text)
  const consentNotices: { purpose: string; language: string; version: string; body: string }[] = [];
  for (const r of consentRecords) {
    if (r.legal_basis !== "consent" || !r.notice_version) continue;
    const lang = (["de", "en"].includes(r.language) ? r.language : "en") as Lang;
    if (consentNotices.some((n) => n.purpose === r.purpose && n.language === lang && n.version === r.notice_version))
      continue;
    const n = (
      await q.query(
        "select body from consent_notice where tenant_id = $1 and purpose = $2 and language = $3 and version = $4",
        [t, r.purpose, lang, r.notice_version],
      )
    ).rows[0];
    const body =
      n?.body ?? (r.notice_version === DEFAULT_NOTICE_VERSION ? DEFAULT_NOTICES[r.purpose as Purpose]?.[lang] : null);
    if (body) consentNotices.push({ purpose: r.purpose, language: lang, version: r.notice_version, body });
  }
  const crmIds = leads.map((l) => l.crm_id).filter(Boolean);
  const emails = [
    ...new Set(leads.map((l) => l.contact?.email).filter((e): e is string => typeof e === "string" && e.includes("@"))),
  ];
  // a card image sealed after the CRM push is part of the copy (Art. 15), opened here
  const cards = new Map<string, string>();
  for (const l of leads)
    if (!l.card_image && l.card_image_sealed && keyring)
      cards.set(l.id, await keyring.open<string>(t, "lead.card_image", l.id, l.card_image_sealed as Buffer));
  return {
    format: "leadfair.dsar.v1",
    generatedAt: new Date().toISOString(),
    leads: leads.map((l) => ({
      id: l.id,
      event: { id: l.event_id, name: l.event_name },
      status: l.status,
      source: l.source,
      contact: l.contact,
      answers: l.answers,
      // Art. 15: the subject's own signature (SVG path data) is part of the copy
      consent: l.consent ?? null,
      notes: l.notes,
      capturedBy: l.captured_by,
      capturedAt: l.captured_at,
      completedAt: l.completed_at,
      score: l.score,
      badgeCode: l.raw_qr,
      locale: l.locale,
      // the photo of the visitor's business card and the text read from it (until retention removes them)
      cardImage: l.card_image ?? cards.get(l.id) ?? null,
      ocrText: l.ocr_text ?? null,
      // the gut rating, contact type, topic, language and owner of the conversation, its person
      rating: l.rating ?? null,
      contactType: l.contact_type ?? null,
      intention: l.intention ?? null,
      visitorLanguage: l.visitor_language ?? null,
      owner: l.owner_label ?? null,
      personId: l.person_id ?? null,
      crm: l.crm_status
        ? { status: l.crm_status, object: l.crm_object, recordId: l.crm_id, at: l.crm_synced_at }
        : null,
    })),
    contacts,
    consentRecords,
    consentNotices,
    consentHistory: await many(
      "select lead_id, purpose, change, method, notice_version, device_time, recorded_at, language, ip, doi_cycle, message_id from consent_history where tenant_id = $1 and lead_id = any($2::uuid[]) order by id",
    ),
    conflictHistory: await many(
      "select entity_id as lead_id, field, losing_value, side, device_id, at from conflict_log where tenant_id = $1 and entity = 'lead' and entity_id = any($2::uuid[])",
    ),
    reviewItems: await many(
      "select subject_id as lead_id, type, status, proposal, decision, created_at, decided_at from review_item where tenant_id = $1 and subject_id = any($2::uuid[])",
    ),
    syncMessages: await many(
      "select lead_id, at, outcome, message from sync_attempt where tenant_id = $1 and lead_id = any($2::uuid[]) order by id",
    ),
    syncLatency: await many(
      "select lead_id, ready_at, synced_at from sync_latency where tenant_id = $1 and lead_id = any($2::uuid[])",
    ),
    crmLinks: await many(
      "select integration, crm_id, action, begun_at, committed_at from crm_link where tenant_id = $1 and split_part(idem_key, ':', 1) = any($2::text[])",
    ),
    matchKeys: await many(
      "select entity, entity_id, key from match_key where tenant_id = $1 and entity_id in (select contact_id from lead_entity where tenant_id = $1 and lead_id = any($2::uuid[]))",
    ),
    crmErasures: crmIds.length
      ? (
          await q.query(
            "select integration_kind, remote_object, remote_id, status, detail, created_at, done_at from crm_erasure where tenant_id = $1 and remote_id = any($2::text[])",
            [t, crmIds],
          )
        ).rows
      : [],
    suppression:
      hashKey && emails.length
        ? (
            await q.query(
              "select reason, created_at from suppression where tenant_id = $1 and subject_hash = any($2::text[])",
              [t, emails.map((e) => subjectHash(hashKey, "email", e))],
            )
          ).rows
        : [],
    followUps: await many(
      "select lead_id, kind, from_address, language, variant, subject, body, attachments, status, created_at, sent_at, bounced_at, complained_at, unsubscribed_at from email_message where tenant_id = $1 and lead_id = any($2::uuid[]) order by created_at",
    ),
    badgeScans: await many(
      "select lead_id, payload, status, provider, created_at, resolved_at from badge_scan where tenant_id = $1 and lead_id = any($2::uuid[])",
    ),
    aiExtraction: await many(
      "select lead_id, model, route, region, prompt_version, fields, at from extraction_run where tenant_id = $1 and lead_id = any($2::uuid[]) order by at",
    ),
    crmRecords:
      await many(`select entity, remote_object, remote_id, last_synced_at from crm_entity_link where tenant_id = $1
                            and entity_id in (select contact_id from lead_entity where tenant_id = $1 and lead_id = any($2::uuid[]))`),
    activity: await many(
      "select entity_id as lead_id, action, ts from audit_log where tenant_id = $1 and entity = 'lead' and entity_id = any($2::text[]) order by seq",
    ),
    // /v1 export files that hold the subject's leads, and the webhook notifications about
    // them (Art. 15 (1)(c): to which of the workspace's endpoints, when, with which result)
    apiExports: await many(
      "select id, format, status, row_count, created_at, ready_at, expires_at from api_export where tenant_id = $1 and lead_ids && $2::uuid[] order by created_at",
    ),
    webhookDeliveries:
      await many(`select o.aggregate_id as lead_id, d.event_type, s.url as endpoint, d.status, d.attempts, d.created_at, d.delivered_at
                                   from outbox_event o join webhook_delivery d on d.tenant_id = o.tenant_id and d.outbox_id = o.id
                                   join webhook_subscription s on s.tenant_id = d.tenant_id and s.id = d.subscription_id
                                   where o.tenant_id = $1 and o.type like 'lead.%' and o.aggregate_id = any($2::text[]) order by d.created_at`),
    // the deduplicated persons and the note logs of these conversations
    ...(await exportConversationData(q, t, ids)),
    ...(await exportImportData(q, t, ids)), // organiser-export rows
    ...(await exportDraftData(q, t, ids)), // follow-up drafts
  };
}

/**
 * leadfair created this CRM record when some report on it pushed first with
 * a create: `lead_sync.action = 'created'` still, or the report's first CRM person decision was `create`. Shared by
 * the erasure and the console delete case (office/delete.ts).
 */
export async function crmRecordCreatedByLeadfair(
  q: Queryable,
  tenantId: string,
  integrationKey: string,
  crmId: string,
): Promise<boolean> {
  const r = await q.query(
    `select 1 from lead_sync s where s.tenant_id = $1 and s.integration_key = $2 and s.crm_id = $3 and (s.action = 'created' or (
       select d.decision from match_decision d where d.tenant_id = s.tenant_id and d.lead_id = s.lead_id and d.source = 'crm' and d.role = 'person' order by d.id limit 1) = 'create')
     limit 1`,
    [tenantId, integrationKey, crmId],
  );
  return (r.rowCount ?? 0) > 0;
}

/** other reports on the same CRM record that are not erased (the rule eraseLead defers on) */
export async function otherReportsOnRecord(
  q: Queryable,
  tenantId: string,
  integrationKey: string,
  crmId: string,
  leadId: string,
): Promise<number> {
  return Number(
    (
      await q.query(
        "select count(*)::int as n from lead_sync s join lead l on l.tenant_id = s.tenant_id and l.id = s.lead_id where s.tenant_id = $1 and s.integration_key = $2 and s.crm_id = $3 and s.lead_id <> $4 and l.erased_at is null",
        [tenantId, integrationKey, crmId, leadId],
      )
    ).rows[0]?.n ?? 0,
  );
}

export interface EraseResult {
  leadId: string;
  erased: boolean;
  crm: { queued: number; skippedExisting: number; notApplicable: number };
  counts: Record<string, number>;
}

/**
 * Erase one lead and every personal value derived from it, in the caller's transaction. CRM records
 * leadfair created are queued for deletion (crm_erasure + JOB_CRM_ERASE) when `propagate` is set.
 */
export async function eraseLead(
  tx: Tx,
  jobs: JobRunner,
  leadId: string,
  opts: {
    propagate: boolean;
    reason: "dsar" | "retention" | "console";
    dsarId?: string;
    hashKey: string;
    /** a console delete of junk / test conversations does not suppress the address (default true) */ suppress?: boolean;
  },
): Promise<EraseResult> {
  const t = tx.ctx.tenantId;
  const res: EraseResult = {
    leadId,
    erased: false,
    crm: { queued: 0, skippedExisting: 0, notApplicable: 0 },
    counts: {},
  };
  const lead = (
    await tx.q("select id, contact, erased_at from lead where tenant_id = $1 and id = $2 for update", [t, leadId])
  ).rows[0];
  if (!lead || lead.erased_at) return res;

  // 1. CRM records of this lead (before the CRM erasure hook removes the links)
  // decided per remote record, not per lead. Several reports can share one CRM record (a
  // returning visitor); leadfair deletes it when the LAST report that uses it is erased, if any report
  // created it. Erasing an earlier report leaves a 'deferred' row that remembers "created by us"
  // (the report's own sync row loses its crm_id below), and the last erasure upgrades it.
  const sync = (
    await tx.q(
      "select integration_key, crm_object, crm_id, action from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' and crm_id is not null",
      [t, leadId],
    )
  ).rows[0];
  if (sync?.crm_id && sync.integration_key) {
    const others = await otherReportsOnRecord(tx.client, t, sync.integration_key, sync.crm_id, leadId);
    const kind =
      sync.integration_key === "fake"
        ? "fake"
        : ((
            await tx.q("select kind from integration where tenant_id = $1 and id::text = $2", [t, sync.integration_key])
          ).rows[0]?.kind ?? "unknown");
    const object = String(sync.crm_object ?? personObject(kind));
    if (
      /^[A-Za-z0-9_]{1,80}$/.test(object) &&
      /^[A-Za-z0-9_.:-]{1,128}$/.test(sync.crm_id) &&
      /^[A-Za-z0-9_-]{1,64}$/.test(sync.integration_key)
    ) {
      const prior = (
        await tx.q(
          "select id, status from crm_erasure where tenant_id = $1 and integration_key = $2 and remote_object = $3 and remote_id = $4 for update",
          [t, sync.integration_key, object, sync.crm_id],
        )
      ).rows[0];
      // "created by leadfair" is decided by the FIRST CRM decision of a report on this record (a later
      // re-push writes action 'updated' and a 'link' decision to its own record), any report, erased or not
      const createdByUs =
        (await crmRecordCreatedByLeadfair(tx.client, t, sync.integration_key, sync.crm_id)) ||
        prior?.status === "deferred";
      const status = others
        ? createdByUs
          ? "deferred"
          : "not_applicable"
        : !opts.propagate
          ? "not_applicable"
          : createdByUs
            ? "pending"
            : "skipped_existing";
      const detail = others
        ? "the CRM record also belongs to another report that is not erased; it is deleted with the last one"
        : !opts.propagate
          ? "retention deletion is local; the CRM is the customer's system of record"
          : createdByUs
            ? null
            : "the record existed in the CRM before; leadfair only added to it";
      let id: string | null = null;
      if (!prior) {
        id = (
          await tx.q(
            `insert into crm_erasure (tenant_id, dsar_id, integration_key, integration_kind, remote_object, remote_id, status, detail) values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
            [t, opts.dsarId ?? null, sync.integration_key, kind, object, sync.crm_id, status, detail],
          )
        ).rows[0].id;
      } else if (
        ["not_applicable", "skipped_existing", "deferred"].includes(prior.status) &&
        prior.status !== status &&
        !(prior.status === "deferred" && status === "not_applicable")
      ) {
        await tx.q(
          "update crm_erasure set status = $3, detail = $4, dsar_id = coalesce($5, dsar_id) where tenant_id = $1 and id = $2",
          [t, prior.id, status, detail, opts.dsarId ?? null],
        );
        id = prior.id;
      }
      if (id && status === "pending") {
        await jobs.enqueue(tx.client, JOB_CRM_ERASE, { tenantId: t, erasureId: id }, { jobKey: `crm-erase:${id}` });
        res.crm.queued++;
      } else if (status === "skipped_existing") res.crm.skippedExisting++;
      else res.crm.notApplicable++;
    }
  }

  // 2. CRM data (contacts, organizations, review items, sync messages, journal), /v1 export files,
  //    webhook events and delivery log, and extraction runs
  // the activity, notes and deals leadfair created are queued with the person record
  const b3 = await eraseLeadCrmData(tx, leadId, {
    propagate: opts.propagate,
    ...(opts.dsarId ? { dsarId: opts.dsarId } : {}),
  });
  res.crm.queued += b3.crmObjects; // activity, notes and deals count as queued CRM deletions too
  await eraseExtractionRuns(tx, leadId);
  // 3. badge scan, conflict log (the delete trigger does not fire for a tombstone) and mail / consent copies
  const del = async (name: string, sql: string) => (res.counts[name] = (await tx.q(sql, [t, leadId])).rowCount ?? 0);
  await del("badge_scan", "delete from badge_scan where tenant_id = $1 and lead_id = $2");
  await del("conflict_log", "delete from conflict_log where tenant_id = $1 and entity = 'lead' and entity_id = $2");
  await del("consent_record", "delete from consent_record where tenant_id = $1 and lead_id = $2");
  await del("consent_history", "delete from consent_history where tenant_id = $1 and lead_id = $2");
  await del("email_message", "delete from email_message where tenant_id = $1 and lead_id = $2");
  await del("crm_consent_update", "delete from crm_consent_update where tenant_id = $1 and lead_id = $2");
  await del("mail_ref", "delete from mail_ref where tenant_id = $1 and lead_id = $2");
  // @relation(US-401, scope=range_start)
  // Conversation tables: the conversation's note entries are deleted here
  // (counted for the audit entry); the person is NOT touched here: the tombstone below sets erased_at, and
  // the 0700 triggers unlink the conversation and recompute its person from the remaining live
  // conversations (values and keys), or delete it with its keys when none remains; 0701 deletes any
  // note entry left and 0703 removes the projections (feed -> <db>_sync). tests/sync/erasure-persons.int.test.ts
  await del("note_entry", "delete from note_entry where tenant_id = $1 and lead_id = $2");
  // @relation(US-401, scope=range_end)
  await tx.q(
    "update lead_sync set crm_id = null, reason = null, error_detail = null, edited_fields = null where tenant_id = $1 and lead_id = $2",
    [t, leadId],
  );
  // 4. the tombstone: ids, event, status, score and timestamps stay; no personal value does
  await tx.q(
    `update lead set contact = '{}', answers = '{}', consent = null, notes = null, card_image = null, card_image_sealed = null, ocr_text = null, raw_qr = null,
       score_override = null, field_hlc = '{}', review_reasons = '{}', crm_reason = null, locale = null, conflicts = 0,
       content_hash = 'erased', deleted_at = coalesce(deleted_at, now()), erased_at = now(), updated_at = now(), version = version + 1
     where tenant_id = $1 and id = $2`,
    [t, leadId],
  );
  // 5. suppression: an erased address never receives a follow-up again
  const email = lead.contact?.email as string | undefined;
  if (email?.includes("@") && opts.suppress !== false)
    await tx.q(
      "insert into suppression (tenant_id, subject_hash, reason) values ($1, $2, 'erased') on conflict do nothing",
      [t, subjectHash(opts.hashKey, "email", email)],
    );
  // /v1 export files holding the lead, and the lead's webhook events + delivery log
  res.counts = {
    ...res.counts,
    contacts: b3.contacts,
    organizations: b3.organizations,
    reviewItems: b3.reviewItems,
    syncAttempts: b3.attempts,
    apiExports: b3.exports,
    webhookEvents: b3.webhooks.outboxEvents,
    webhookDeliveries: b3.webhooks.deliveries,
    webhookAttempts: b3.webhooks.attempts,
  };
  res.erased = true;
  await tx.audit("privacy.lead_erased", "lead", leadId, {
    reason: opts.reason,
    dsarId: opts.dsarId ?? null,
    counts: res.counts,
    crm: res.crm,
  });
  return res;
}
