// @relation(US-208b, US-205b, US-210a-AC5, US-344-AC1, scope=file)
// CRM write model. What the push
// sends besides the person and organization:
//   - one activity per conversation (answers, intention, rating, contact type, owner; never lead.notes)
//   - one CRM note per note entry (author, time; edits and deletes follow), remote ids on note_entry
//   - one deal per person and intention, where the mapping opens deals
//   - the routed owner as the CRM record owner (connector findOwner by the owner's e-mail)
// and the guard: the hash of every value written per CRM record and field (crm_written), so a
// later correction overwrites a field only while the CRM still holds our value; otherwise a review
// item 'crm_changed' lets the CRM admin choose (keep CRM / use correction).
import type { Db, Queryable, Tx } from "@leadfair/db";
import type { MappingDoc } from "@leadfair/domain";
import {
  activityMarker,
  mapObject,
  renderSubject,
  writtenHash,
  type CanonicalLead,
  type CrmConflict,
  type CrmConnector,
  type DealInput,
  type NoteEntryRequest,
  type RemoteValue,
  type SyncOutcome,
  type SyncRequest,
} from "@leadfair/connector-sdk";
import { createHash, createHmac } from "node:crypto";
import { log } from "../obs/log.ts";
import { ratingConfigOf, ratingLevel } from "@leadfair/design-tokens/vocab";

export interface Conversation {
  personId: string | null;
  /** the stored level key (legacy A / B / C possible) */
  rating: string | null;
  /** the level on the event's scale, null when unrated, the rating is switched off or the key is unknown */
  ratingLabel?: string | null;
  /** what the CRM rating field and the exports receive (the level's crm_value) */
  ratingCrm?: string | null;
  contactType: string | null;
  intention: string | null;
  ownerUserId: string | null;
  ownerLabel: string | null;
  /** the owner's login e-mail (CRM owner lookup); the label is a display name */
  ownerEmail: string | null;
  ownerSource: string | null;
}

export async function loadConversation(q: Queryable, tenantId: string, leadId: string): Promise<Conversation> {
  const r =
    (
      await q.query(
        "select l.person_id, l.rating, e.rating as rating_cfg, l.contact_type, l.intention, l.owner_user_id, l.owner_label, l.owner_source, u.email as owner_email from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id left join app_user u on u.id = l.owner_user_id where l.tenant_id = $1 and l.id = $2",
        [tenantId, leadId],
      )
    ).rows[0] ?? {};
  // owner_label carries the member's display name; the CRM owner is still found by the login e-mail
  const ownerEmail = r.owner_email ?? (EMAIL.test(r.owner_label ?? "") ? r.owner_label : null);
  const level = r.rating ? ratingLevel(ratingConfigOf(r.rating_cfg), r.rating) : null;
  return {
    personId: r.person_id ?? null,
    rating: r.rating ?? null,
    ratingLabel: level?.label_en ?? null,
    ratingCrm: level?.crm_value ?? null,
    contactType: r.contact_type ?? null,
    intention: r.intention ?? null,
    ownerUserId: r.owner_user_id ?? null,
    ownerLabel: r.owner_label ?? null,
    ownerEmail,
    ownerSource: r.owner_source ?? null,
  };
}

export interface NoteRow {
  id: string;
  author: string;
  at: string;
  body: string;
  version: number;
  deleted: boolean;
  edited: boolean;
  legacy: boolean;
}

/**
 * Every SHARED entry of the conversation in log order (deleted ones too: their CRM note is removed).
 * Legacy owner-only entries (visibility owner) stay private, never in the CRM.
 */
export async function loadNotes(q: Queryable, tenantId: string, leadId: string): Promise<NoteRow[]> {
  const r = await q.query(
    "select id, author_label, created_at, body, version, deleted_at, edited_at, origin from note_entry where tenant_id = $1 and lead_id = $2 and (visibility = 'team' or deleted_at is not null) order by hlc, id",
    [tenantId, leadId],
  );
  return r.rows.map((x) => ({
    id: x.id,
    author: x.author_label,
    at: new Date(x.created_at).toISOString(),
    body: x.body ?? "",
    version: Number(x.version),
    deleted: x.deleted_at !== null,
    edited: x.edited_at !== null,
    legacy: x.origin === "legacy",
  }));
}

export const noteRequests = (notes: readonly NoteRow[]): NoteEntryRequest[] =>
  notes
    .filter((n) => n.deleted || n.body.trim() !== "")
    .map((n) => ({
      id: n.id,
      version: n.version,
      deleted: n.deleted,
      input: {
        body: n.body,
        author: n.author,
        at: n.at,
        marker: activityMarker(`note:${n.id}`),
        ...(n.edited ? { edited: true } : {}),
      },
      ...(n.legacy ? { legacy: true } : {}),
    }));

/** the deal of this person and intention (shared key), when the mapping opens one */
export function dealRequest(mapping: MappingDoc, l: CanonicalLead, personKey: string): SyncRequest["deal"] {
  const dm = mapping.deal;
  const intention = l.lead.intention?.trim();
  if (!dm?.enabled || !intention) return undefined;
  if (dm.intentions?.length && !dm.intentions.includes(intention)) return undefined;
  const key = `${personKey}:${createHash("sha256").update(intention).digest("hex").slice(0, 16)}`;
  const fields = mapObject({ role: "person", object: dm.object, fields: dm.fields, alsoMatch: [] }, l).fields;
  const input: DealInput = {
    name: renderSubject(dm.name, l).trim() || intention,
    fields,
    marker: activityMarker(`deal:${key}`),
    at: l.lead.completedAt ?? l.lead.capturedAt,
  };
  return { key, input };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/**
 * The owner's CRM user id; a CRM without that user leaves the CRM default owner. A refused
 * lookup (missing owners scope, 403) is reported as a warning for the sync log / CRM card, not swallowed.
 */
export async function ownerCrmId(
  c: CrmConnector,
  ownerLabel: string | null,
): Promise<{ id?: string; warning?: string }> {
  if (!ownerLabel || !EMAIL.test(ownerLabel) || !c.findOwner) return {};
  try {
    const id = await c.findOwner(ownerLabel);
    return id
      ? { id }
      : { warning: "CRM owner not written: the owner has no user in the CRM (the CRM default owner stays)" };
  } catch (e) {
    const ce = e as { code?: string; status?: number };
    log("warn", "crm owner lookup failed", { code: ce.code ?? null });
    if (ce.status === 403 || ce.code === "MISSING_SCOPES")
      return {
        warning: "CRM owner not written: the CRM connection lacks the owners permission (scope); reconnect the CRM",
      };
    if (ce.status !== undefined && ce.status >= 500) throw e; // an outage signal, not a missing owner
    return { warning: `CRM owner not written: the owner lookup failed (${ce.code ?? ce.status ?? "error"})` };
  }
}

/** the hash of a written value is keyed per workspace (an unkeyed hash of an e-mail is reversible) */
export const keyedHash = (key: Buffer | string) => (v: RemoteValue | undefined) =>
  createHmac("sha256", key)
    .update(
      String(v ?? "")
        .trim()
        .toLowerCase(),
    )
    .digest("hex")
    .slice(0, 32);

// @relation(US-205b, scope=range_start)
/**
 * What was written to one CRM record, per target and by which conversation,
 * and which conversation created the record (journal: `<lead>:person|organization` committed as created).
 */
export function writtenLookup(db: Db, tenantId: string, crmKey: string): NonNullable<SyncRequest["written"]> {
  return (ref, targets) =>
    db.read(tenantId, async (q) => {
      const rows = (
        await q.query(
          "select target, value_hash, lead_id from crm_written where tenant_id = $1 and integration_key = $2 and remote_object = $3 and remote_id = $4 and target = any($5)",
          [tenantId, crmKey, ref.object, ref.id, [...targets]],
        )
      ).rows;
      // the creator: this conversation's person/organization step, or (after the step was forgotten for a
      // re-link, error-queue edit) the entity step of a local contact / organization that only this one
      // conversation uses
      const created = (
        await q.query(
          `select split_part(idem_key, ':', 1) as lead from crm_link where tenant_id = $1 and integration = $2 and crm_id = $3 and action = 'created' and (idem_key like '%:person' or idem_key like '%:organization')
         union all
         select (select min(le.lead_id::text) from lead_entity le where le.tenant_id = $1 and (le.contact_id::text = split_part(c.idem_key, ':', 3) or le.organization_id::text = split_part(c.idem_key, ':', 3))
                 having count(distinct le.lead_id) = 1) as lead
         from crm_link c where c.tenant_id = $1 and c.integration = $2 and c.crm_id = $3 and c.action = 'created' and c.idem_key like 'entity:%'
         limit 1`,
          [tenantId, crmKey, ref.id],
        )
      ).rows.find((r) => r.lead);
      return {
        byTarget: Object.fromEntries(
          rows.map((r) => [r.target, { hash: r.value_hash as string, lead: (r.lead_id as string | null) ?? null }]),
        ),
        createdBy: (created?.lead as string | undefined) ?? null,
      };
    });
}
// @relation(US-205b, scope=range_end)

/** what was written per record and field (hash only; no CRM value is kept) */
export async function recordWritten(
  tx: Tx,
  crmKey: string,
  leadId: string,
  out: Extract<SyncOutcome, { status: "synced" }>,
  hash: (v: RemoteValue | undefined) => string = writtenHash,
) {
  for (const s of [out.person, out.organization]) {
    if (!s?.values) continue;
    for (const [target, v] of Object.entries(s.values)) {
      if (v === null || v === undefined || String(v).trim() === "") continue;
      await tx.q(
        `insert into crm_written (tenant_id, integration_key, remote_object, remote_id, target, value_hash, lead_id) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (tenant_id, integration_key, remote_object, remote_id, target) do update set value_hash = excluded.value_hash, lead_id = excluded.lead_id, written_at = now()`,
        [tx.ctx.tenantId, crmKey, s.ref.object, s.ref.id, target, hash(v), leadId],
      );
    }
  }
}

/** the CRM note id of each entry, per integration (note_entry.crm_remote_ids) */
export async function recordNotes(tx: Tx, crmKey: string, out: Extract<SyncOutcome, { status: "synced" }>) {
  for (const n of out.notes ?? []) {
    if (!n.ref || n.action === "unchanged" || n.action === "skipped") continue;
    await tx.q(
      "update note_entry set crm_remote_ids = crm_remote_ids || jsonb_build_object($3::text, $4::text) where tenant_id = $1 and id = $2",
      [tx.ctx.tenantId, n.id, crmKey, n.action === "deleted" ? `deleted:${n.ref.id}` : n.ref.id],
    );
  }
}

export const CONFLICT_REASON = "Your CRM admin decides: the CRM value changed since we wrote it";
export const CORRECTION_SENT = "Correction sent";

// @relation(US-205b-AC2, scope=range_start)
/** One open review item per lead with the fields whose CRM value changed since */
export async function openConflictReview(
  tx: Tx,
  lead: { id: string; eventId: string },
  crm: { key: string; kind: string },
  conflicts: readonly CrmConflict[],
  fieldsOf: (target: string) => string[],
) {
  const items = conflicts.map((c) => ({
    role: c.role,
    object: c.ref.object,
    id: c.ref.id,
    target: c.target,
    fields: fieldsOf(c.target),
    crmValue: c.crmValue,
    correction: c.ours,
  }));
  const id = (
    await tx.q(
      `insert into review_item (tenant_id, type, status, subject_id, event_id, proposal, confidence, created_by)
     values ($1, 'crm_changed', 'open', $2, $3, $4, null, $5)
     on conflict (tenant_id, type, subject_id) where status = 'open' do update set proposal = excluded.proposal, updated_at = now()
     returning id`,
      [
        tx.ctx.tenantId,
        lead.id,
        lead.eventId,
        {
          integrationKey: crm.key,
          crm: crm.kind,
          reason: "CRM value changed since: keep CRM / use correction",
          conflicts: items,
        },
        tx.ctx.actor,
      ],
    )
  ).rows[0].id as string;
  await tx.audit("review.opened", "review_item", id, {
    type: "crm_changed",
    leadId: lead.id,
    targets: items.map((i) => i.target),
  });
  return id;
}
// @relation(US-205b-AC2, scope=range_end)
