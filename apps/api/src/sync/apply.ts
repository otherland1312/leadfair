// @relation(US-208, scope=file)
// Write path of the offline sync (SPEC-05 "Apply"): one transaction per batch, inside Db.command
// (tenant-scoped, RLS forced). The ordering and merge rules live in @leadfair/sync-core
// `applyBatchCore` (shared with the chaos harness); this file supplies the Postgres store:
//   - per-lead advisory lock, row lock, idempotency (sync_mutation)
//   - authorisation: event scope (policy), ownership (booth staff / API keys write only their own
//     leads), the merged event checked again
//   - persist: lead + field clocks, conflict_log (large values as a hash), server score,
//     audit (paths only), pipeline (badge lookup, CRM push; re-push after edits to a synced lead)
//   - every mutation inside a SAVEPOINT: an unexpected error rejects that mutation only
// Device binding: a device id belongs to the principal that registered it; wiped
// devices are refused.
// Conversation columns (rating, contact type, visitor language, capturing device), the note log
// (entity "note_entry": team members append, authors edit / delete their own) and the same-capture
// rule of a second source of the same person from the same phone and login within 2 minutes is
// attached to the first conversation; the server never merges two conversations otherwise.
import { canonical, sha256hex, type Tx } from "@leadfair/db";
import type { Lead } from "@leadfair/domain";
import type { JobRunner } from "@leadfair/jobs";
import { can, canAppendNote, canEditNote, ownsOrManages } from "@leadfair/policy";
import { score } from "@leadfair/questionnaire-engine";
import {
  applyBatchCore,
  type Applied,
  type BatchStore,
  type MutationEnvelope,
  type MutationResponse,
  type NoteStore,
  type ServerLeadRecord,
  type ServerNoteRecord,
  type StoredLead,
} from "@leadfair/sync-core";
import { SAME_CAPTURE_WINDOW_MS } from "@leadfair/domain";
import { decodeHlc } from "@leadfair/sync-core";

import type { Principal } from "../auth/principal.ts";
import { enqueueSync, requeueAfterEdit } from "../jobs/pipeline.ts";
import { log } from "../obs/log.ts";
import { getEvent, isUuid, setSync, toLead, type EventRow } from "../repo.ts";
import { enqueueBadgeScan } from "./badge.ts";
import { serverNow } from "./clock.ts";
import { handoverStore } from "../routing/handover.ts";
import { helpStores } from "./help.ts";
import { installSignalHooks } from "../signals/hooks.ts";

/** how far back a phone may date an entry (the offline window). */
const NOTE_BACKDATE_MS = 14 * 86_400_000;

export interface ApplyDeps {
  jobs: JobRunner;
}

export type DeviceCheck = { ok: true } | { ok: false; status: 403 | 410; error: string };

/** Values larger than this go to conflict_log as a hash, never as a copy (card images). */
const MAX_LOGGED_VALUE = 2000;

function toRecord(row: Record<string, unknown>): ServerLeadRecord {
  const base = toLead(row);
  const lead: StoredLead = {
    ...base.lead,
    status: base.status as StoredLead["status"],
    ...(row.deleted_at ? { deletedAt: new Date(row.deleted_at as string).toISOString() } : {}),
    ...(row.rating ? { rating: row.rating as StoredLead["rating"] & string } : {}),
    ...(row.contact_type ? { contactType: row.contact_type as StoredLead["contactType"] & string } : {}),
    ...(row.visitor_language ? { visitorLanguage: row.visitor_language as string } : {}),
  };
  return {
    lead,
    clocks: (row.field_hlc as Record<string, string>) ?? {},
    version: row.version as number,
    conflicts: (row.conflicts as number) ?? 0,
  };
}

/** The domain Lead used for the content hash and the existing pipeline. */
function domainLead(l: StoredLead): Lead {
  const { status: _s, deletedAt: _d, ...rest } = l;
  return rest;
}

/** Register the device for this principal, or refuse it (wiped, or bound to someone else). */
export async function checkDevice(tx: Tx, p: Principal, deviceId: string, appVersion?: string): Promise<DeviceCheck> {
  const t = tx.ctx.tenantId;
  // first use registers the device for this login (concurrent first requests are safe)
  await tx.q(
    "insert into device (tenant_id, id, principal, app_version) values ($1, $2, $3, $4) on conflict do nothing",
    [t, deviceId, p.ref, appVersion ?? null],
  );
  const row = (
    await tx.q("select principal, wipe_requested_at from device where tenant_id = $1 and id = $2 for update", [
      t,
      deviceId,
    ])
  ).rows[0];
  if (row?.wipe_requested_at) return { ok: false, status: 410, error: "wiped" };
  if (row && row.principal !== p.ref) return { ok: false, status: 403, error: "device belongs to another login" };
  await tx.q(
    "update device set last_seen = now(), app_version = coalesce($3, app_version) where tenant_id = $1 and id = $2",
    [t, deviceId, appVersion ?? null],
  );
  return { ok: true };
}

export async function applyBatch(
  d: ApplyDeps,
  tx: Tx,
  p: Principal,
  batch: MutationEnvelope,
  traceId: string,
): Promise<MutationResponse | DeviceCheck> {
  const t = tx.ctx.tenantId;
  const dev = await checkDevice(tx, p, batch.device_id, batch.app_version);
  if (!dev.ok) return dev;
  // The concurrent-device meter (lead insert trigger) counts this device, not the login
  await tx.q("select set_config('lc.device_id', $1, true)", [batch.device_id]);
  const events = new Map<string, EventRow | null>();
  const eventOf = async (id: string) => {
    if (!events.has(id)) events.set(id, isUuid(id) ? await getEvent(tx.client, t, id) : null);
    return events.get(id)!;
  };
  const owners = new Map<string, { principal: string; trace: string; status: string; attachedTo: string | null }>();
  // SPEC-24: leads erased by a data-subject request or retention refuse every later mutation
  const erased = new Set<string>();
  let sp = 0;
  // an ending login drains what the phone holds, but creates nothing captured after
  // its access ended (removal, passed access_until, "Sign out anyway"). Device clocks get 10 minutes.
  let cutoff: number | null | undefined;
  const drainCutoff = async (): Promise<number | null> => {
    if (cutoff !== undefined) return cutoff;
    const ended = p.ending && p.ending !== "wiped" && p.actor.type === "user";
    const at = ended
      ? (await tx.q("select auth_drain_cutoff($1, $2, $3) as at", [t, p.actor.id, p.session?.id ?? null])).rows[0]?.at
      : null;
    cutoff = at ? new Date(at).getTime() : null;
    return cutoff;
  };
  const DRAIN_SKEW_MS = 10 * 60_000;

  const store: BatchStore = {
    async admit(out, existing) {
      if (existing || !p.ending) return null;
      const end = await drainCutoff();
      const captured = Date.parse(out.record.lead.capturedAt ?? "");
      if (end === null || !Number.isFinite(captured) || captured <= end + DRAIN_SKEW_MS) return null;
      return {
        code: "access_ended",
        reason: "captured after your access to this workspace ended; it stays on this phone",
        retryable: false,
      };
    },
    async lock(leadId) {
      await tx.q("select pg_advisory_xact_lock(hashtextextended($1 || ':' || $2, 727101))", [t, leadId]);
    },
    async seen(mutationId) {
      const r = (
        await tx.q("select result from sync_mutation where tenant_id = $1 and mutation_id = $2", [t, mutationId])
      ).rows[0];
      return r ? r.result : null;
    },
    async load(leadId) {
      const row = (await tx.q("select * from lead where tenant_id = $1 and id = $2 for update", [t, leadId])).rows[0];
      if (!row) return null;
      if (row.erased_at) erased.add(leadId);
      owners.set(leadId, {
        principal: row.captured_by_principal,
        trace: row.trace_id,
        status: row.status,
        attachedTo: row.attached_to ?? null,
      });
      return toRecord(row);
    },
    async authorize({ existing, eventId }) {
      const ev = await eventOf(eventId);
      if (!ev)
        return { code: "unknown_event", reason: "the lead's event does not exist in this workspace", retryable: false };
      if (!can(p, "lead.capture", { eventId: ev.id }).allow)
        return { code: "forbidden", reason: "the event is outside your scope", retryable: false };
      if (existing && erased.has(existing.lead.id))
        return {
          code: "erased",
          reason: "this lead was erased (data-subject request or retention); the phone drops its copy",
          retryable: false,
        };
      if (existing) {
        const o = owners.get(existing.lead.id);
        if (o && !ownsOrManages(p, p.ref, o.principal))
          return { code: "forbidden", reason: "this lead was captured by someone else", retryable: false };
      }
      return null;
    },
    async persist(m, out, existing) {
      const lead = out.record.lead;
      // attribution comes from the verified login, not from the device
      if (out.created) lead.capturedBy = p.label.slice(0, 200) || lead.capturedBy;
      const ev = await eventOf(lead.eventId);
      const dl = domainLead(lead);
      const s = ev ? score(ev.questionnaire, dl).score : null;
      const contentHash = sha256hex(canonical(dl));
      const prior = owners.get(m.id);
      const leadTrace = prior?.trace ?? traceId;
      await tx.q(
        `insert into lead (tenant_id, id, event_id, status, source, contact, answers, consent, notes, captured_by, captured_by_principal,
            captured_at, completed_at, card_image, raw_qr, trace_id, content_hash, field_hlc, conflicts, score, score_version, deleted_at, version,
            rating, contact_type, visitor_language, captured_device)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)
         on conflict (tenant_id, id) do update set status = excluded.status, contact = excluded.contact, answers = excluded.answers,
           consent = excluded.consent, notes = excluded.notes, completed_at = excluded.completed_at, card_image = excluded.card_image,
           raw_qr = excluded.raw_qr, content_hash = excluded.content_hash, field_hlc = excluded.field_hlc, conflicts = excluded.conflicts,
           score = excluded.score, score_version = excluded.score_version, deleted_at = excluded.deleted_at, version = excluded.version,
           rating = excluded.rating, contact_type = excluded.contact_type, visitor_language = excluded.visitor_language,
           updated_at = now()`,
        [
          t,
          m.id,
          lead.eventId,
          lead.status,
          lead.source,
          lead.contact,
          lead.answers,
          lead.consent ?? null,
          lead.notes ?? null,
          lead.capturedBy,
          prior?.principal ?? p.ref,
          lead.capturedAt,
          lead.completedAt ?? null,
          lead.cardImage ?? null,
          lead.rawQr ?? null,
          leadTrace,
          contentHash,
          out.record.clocks,
          out.record.conflicts,
          s,
          ev?.questionnaireVersionId ?? null,
          lead.deletedAt ?? null,
          out.record.version,
          lead.rating ?? null,
          lead.contactType ?? null,
          lead.visitorLanguage ?? null,
          batch.device_id,
        ],
      );
      for (const l of out.lost) {
        const json = JSON.stringify(l.value ?? null);
        const kept =
          l.path === "cardImage" || json.length > MAX_LOGGED_VALUE
            ? { sha256: sha256hex(json), bytes: json.length }
            : (l.value ?? null);
        await tx.q(
          "insert into conflict_log (tenant_id, entity, entity_id, field, losing_value, losing_hlc, winning_hlc, side, device_id) values ($1, 'lead', $2, $3, $4, $5, $6, $7, $8)",
          [t, m.id, l.path, JSON.stringify(kept), l.hlc, l.winner, l.side, batch.device_id],
        );
      }
      if (out.changed.length || out.lost.length || out.created) {
        await tx.audit(out.created ? "lead.captured" : "lead.updated", "lead", m.id, {
          via: "sync",
          device: batch.device_id,
          eventId: lead.eventId,
          source: lead.source,
          fields: [...out.changed].sort(),
          conflicts: out.lost.length,
          ...(out.status ? { status: out.status } : {}),
          ...(out.dropped.length ? { dropped: out.dropped.map((x) => `${x.path}:${x.code}`) } : {}),
        });
      }
      // @relation(US-208, scope=range_start)
      // Same capture: only at the first capture, only when it is clearly the same visitor
      const same =
        out.created && !lead.deletedAt ? await attachSameCapture({ jobs: d.jobs, tx, leadId: m.id, eventOf }) : null;
      // @relation(US-208, scope=range_end)
      if (same?.attachedTo) {
        return {
          mutation_id: m.mutation_id,
          id: m.id,
          version: out.record.version,
          created: out.created,
          conflicts: out.lost.length,
          dropped: out.dropped,
          replayed: false,
          attached_to: same.attachedTo,
        } satisfies Applied;
      }
      const hint = same?.possible ? { possible_same_capture: same.possible } : {};
      // Pipeline: badge ids are looked up first; a completed lead goes to the CRM push.
      let badgePending = false;
      if (out.created && lead.source === "badge" && lead.rawQr) {
        badgePending = await enqueueBadgeScan(d.jobs, tx, {
          leadId: m.id,
          eventId: lead.eventId,
          payload: lead.rawQr,
          traceId: leadTrace,
        });
      } else if (existing && lead.source === "badge") {
        badgePending =
          ((
            await tx.q("select 1 from badge_scan where tenant_id = $1 and lead_id = $2 and status = 'pending'", [
              t,
              m.id,
            ])
          ).rowCount ?? 0) > 0;
      }
      const completedNow = out.status?.to === "captured";
      // an edit to a lead that already reached the CRM is pushed again, never silently kept local
      const editedAfterSync =
        !completedNow && existing !== null && prior?.status === "synced" && out.changed.length > 0;
      // @relation(US-206-AC2, scope=range_start)
      // an edit to a lead the CRM refused (error queue) is tried again: the device may have fixed it; so is an
      // edit of a CSV-only conversation (the visitor's e-mail added later makes it a person)
      const editedAfterError =
        !completedNow &&
        !editedAfterSync &&
        existing !== null &&
        out.changed.length > 0 &&
        !lead.deletedAt &&
        Boolean(lead.completedAt) &&
        (
          await tx.q(
            "select 1 from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm' and status in ('error', 'csv_only')",
            [t, m.id],
          )
        ).rowCount === 1;
      // @relation(US-206-AC2, scope=range_end)
      const changedContact = out.changed.filter((x) => x.startsWith("contact.")).map((x) => x.slice(8));
      if (!lead.deletedAt && !badgePending && editedAfterSync) {
        await requeueAfterEdit(d.jobs, tx, dl, leadTrace, changedContact);
      } else if ((completedNow || editedAfterSync || editedAfterError) && !lead.deletedAt) {
        await setSync(tx, m.id, { status: "pending" });
        if (!badgePending) await enqueueSync(d.jobs, tx, dl, leadTrace);
      } else if (
        !completedNow &&
        existing !== null &&
        changedContact.length &&
        !lead.deletedAt &&
        !badgePending &&
        (await tx.q("select 1 from lead where tenant_id = $1 and id = $2 and status = 'needs_review'", [t, m.id]))
          .rowCount === 1
      ) {
        // @relation(US-222-AC2, scope=range_start)
        // The booth confirmed fields of a held lead on the phone: the hold is computed again
        // without them (the review item disappears when no reason is left)
        await tx.q(
          "update lead set status = 'captured', review_reasons = '{}', updated_at = now() where tenant_id = $1 and id = $2",
          [t, m.id],
        );
        // @relation(US-222-AC2, scope=range_end)
        await enqueueSync(d.jobs, tx, dl, leadTrace);
      }
      return {
        mutation_id: m.mutation_id,
        id: m.id,
        version: out.record.version,
        created: out.created,
        conflicts: out.lost.length,
        dropped: out.dropped,
        replayed: false,
        ...hint,
      } satisfies Applied;
    },
    async remember(mutationId, leadId, result, entity = "lead") {
      if (!isUuid(mutationId) || !isUuid(leadId)) return;
      await tx.q(
        "insert into sync_mutation (tenant_id, mutation_id, device_id, lead_id, result, entity) values ($1, $2, $3, $4, $5, $6) on conflict do nothing",
        [t, mutationId, batch.device_id, leadId, result, entity],
      );
      if (result.rejected)
        await tx.audit("sync.rejected", entity, leadId, { code: result.rejected.code, device: batch.device_id });
    },
    async isolate(fn) {
      const name = `m${++sp}`;
      await tx.q(`savepoint ${name}`);
      try {
        const r = await fn();
        await tx.q(`release savepoint ${name}`);
        return r;
      } catch (e) {
        await tx.q(`rollback to savepoint ${name}`);
        throw e;
      }
    },
  };

  store.notes = noteStore(tx, p, batch.device_id, erased);
  // @relation(US-241, scope=range_start)
  // The phone's queued hand-over (sync contract 1.6 §4)
  store.handovers = handoverStore(tx, p, batch.device_id);
  // @relation(US-241, scope=range_end)
  // @relation(US-247, scope=range_start)
  // "Need help at the booth" and "On my way"
  store.simple = helpStores(tx, p, batch.device_id);
  // @relation(US-247, scope=range_end)
  // booth signals (hand-over, mention, help) and the account match, in the mutation's transaction
  installSignalHooks(store, tx, d.jobs, p);

  const res = await applyBatchCore(store, batch, {
    nowMs: Date.now(),
    onError: (e, m) =>
      log("error", "sync mutation failed; rejected and kept on the device", {
        err: (e as Error).message,
        mutationId: m.mutation_id,
      }),
  });
  return { ...res, server_time: Date.now(), hlc: serverNow() };
}

// ---------------------------------------------------------------- the note log

// @relation(US-210a, scope=range_start)
function toNoteRecord(row: Record<string, unknown>): ServerNoteRecord {
  return {
    note: {
      id: row.id as string,
      leadId: row.lead_id as string,
      body: row.body as string,
      createdAt: new Date(row.created_at as string).toISOString(),
      ...(row.deleted_at ? { deletedAt: new Date(row.deleted_at as string).toISOString() } : {}),
      visibility: row.visibility as "team" | "owner",
      mentions: (row.mentions as string[] | null) ?? [],
      authorPrincipal: row.author_principal as string,
      hlc: row.hlc as string,
    },
    clocks: (row.field_hlc as Record<string, string>) ?? {},
    version: row.version as number,
    conflicts: 0,
  };
}
// @relation(US-210a, scope=range_end)

function noteStore(tx: Tx, p: Principal, deviceId: string, erasedLeads: Set<string>): NoteStore {
  const t = tx.ctx.tenantId;
  const redirect = new Map<string, string>();
  const legacy = new Set<string>();
  return {
    author: () => p.ref,
    async load(noteId) {
      const row = (await tx.q("select * from note_entry where tenant_id = $1 and id = $2 for update", [t, noteId]))
        .rows[0];
      if (row?.origin === "legacy") legacy.add(noteId);
      return row ? toNoteRecord(row) : null;
    },
    async authorize({ existing, leadId }) {
      if (!isUuid(leadId)) return { code: "invalid", reason: "leadId must be a uuid", retryable: false };
      const cols = "id, event_id, captured_by_principal, deleted_at, erased_at, attached_to, status";
      let c = (await tx.q(`select ${cols} from lead where tenant_id = $1 and id = $2`, [t, leadId])).rows[0];
      // @relation(US-208, scope=range_start)
      // Same capture: notes written on the attached second scan go to the first conversation
      if (c?.attached_to && !c.erased_at) {
        c = (await tx.q(`select ${cols} from lead where tenant_id = $1 and id = $2`, [t, c.attached_to])).rows[0];
        if (c) redirect.set(leadId, c.id);
      }
      // @relation(US-208, scope=range_end)
      if (!c) return { code: "unknown_lead", reason: "this workspace has no such conversation", retryable: false };
      if (c.erased_at || erasedLeads.has(leadId))
        return { code: "erased", reason: "the conversation was erased; the phone drops its copy", retryable: false };
      if (c.deleted_at) return { code: "forbidden", reason: "the conversation was deleted", retryable: false };
      if (!canAppendNote(p, p.ref, { eventId: c.event_id, capturedByPrincipal: c.captured_by_principal }))
        return { code: "forbidden", reason: "you cannot add notes to this conversation", retryable: false };
      // a discarded conversation is out of the team view; only its capturer and the managers write to it
      if (c.status === "discarded" && !ownsOrManages(p, p.ref, c.captured_by_principal))
        return { code: "forbidden", reason: "the conversation was discarded", retryable: false };
      if (existing && !canEditNote(p.ref, existing.note.authorPrincipal))
        return { code: "forbidden", reason: "only the author edits or deletes an entry", retryable: false };
      return null;
    },
    async persist(m, out, existing) {
      const n = out.record.note;
      const userId = /^user:[0-9a-f-]{36}$/.test(p.ref) ? p.ref.slice(5) : null;
      // nothing to store (e.g. every patch dropped on a deleted entry)
      if (!out.created && !out.changed.length && !out.lost.length) {
        return {
          mutation_id: m.mutation_id,
          id: m.id,
          version: out.record.version,
          created: false,
          conflicts: 0,
          dropped: out.dropped,
          replayed: false,
        } satisfies Applied;
      }
      // a backdated entry cannot jump to the top of the log: the order key is at most the offline window old
      const hlc = out.created && decodeHlc(n.hlc).wall < Date.now() - NOTE_BACKDATE_MS ? serverNow() : n.hlc;
      // @relation(US-246, scope=range_start)
      const r = await tx.q(
        `insert into note_entry (tenant_id, id, lead_id, author_principal, author_user_id, author_label, body, created_at, hlc, field_hlc, deleted_at, version, visibility, mentions)
         values ($1, $2, $3, $4, $5, $6, $7, greatest(least($8::timestamptz, now()), now() - $14 * interval '1 millisecond'), $9, $10, $11, $12, $13, _lc_team_mentions($1, $3, $16::uuid[]))
         on conflict (tenant_id, id) do update set body = excluded.body, field_hlc = excluded.field_hlc, deleted_at = excluded.deleted_at,
           visibility = excluded.visibility, edited_at = case when $15 then now() else note_entry.edited_at end, version = excluded.version, updated_at = now(),
           mentions = case when excluded.deleted_at is not null then '{}' else excluded.mentions end
         where note_entry.author_principal = excluded.author_principal and note_entry.deleted_at is null`,
        // Mentions = event team members only (_lc_team_mentions); a deleted entry mentions nobody
        [
          t,
          m.id,
          n.leadId,
          n.authorPrincipal,
          userId,
          p.label.slice(0, 200) || "unknown",
          n.body,
          n.createdAt,
          hlc,
          out.record.clocks,
          n.deletedAt ?? null,
          out.record.version,
          n.visibility ?? "team",
          NOTE_BACKDATE_MS,
          out.edited,
          n.mentions ?? [],
        ],
      );
      // @relation(US-246, scope=range_end)
      if (!r.rowCount) throw new Error("note entry not writable (author or deletion changed concurrently)");
      // the legacy entry and lead.notes stay one text: a log edit writes the field, a log delete clears it for good
      if (legacy.has(m.id) && (out.edited || out.deleted)) {
        await tx.q(
          "update lead set notes = $3, field_hlc = field_hlc || jsonb_build_object('notes', $4::text), updated_at = now(), version = version + 1 where tenant_id = $1 and id = $2",
          [t, n.leadId, out.deleted ? null : n.body, serverNow()],
        );
      }
      const into = redirect.get(n.leadId);
      if (into) await tx.q("update note_entry set lead_id = $3 where tenant_id = $1 and id = $2", [t, m.id, into]);
      for (const l of out.lost) {
        await tx.q(
          "insert into conflict_log (tenant_id, entity, entity_id, field, losing_value, losing_hlc, winning_hlc, side, device_id) values ($1, 'note_entry', $2, $3, $4, $5, $6, $7, $8)",
          [t, m.id, l.path, JSON.stringify(l.value ?? null), l.hlc, l.winner, l.side, deviceId],
        );
      }
      if (out.created || out.changed.length) {
        // ids only: the text never goes into the audit log
        await tx.audit(out.created ? "note.added" : out.deleted ? "note.deleted" : "note.edited", "note_entry", m.id, {
          via: "sync",
          device: deviceId,
          leadId: n.leadId,
          ...(existing ? {} : { origin: "device" }),
        });
      }
      return {
        mutation_id: m.mutation_id,
        id: m.id,
        version: out.record.version,
        created: out.created,
        conflicts: out.lost.length,
        dropped: out.dropped,
        replayed: false,
      } satisfies Applied;
    },
  };
}

// ---------------------------------------------------------------- same capture

// @relation(US-208, scope=range_start)
/**
 * A conversation just created on this phone by this login is attached to one captured on the same phone
 * by the same login, of another source, at most SAME_CAPTURE_WINDOW_MS earlier, only when it is clearly
 * the same visitor: the same badge / QR payload, or the same e-mail (not a role address) with compatible
 * names. The first conversation is complemented (empty fields only; never consent), its clocks stamped,
 * it is re-scored and goes to the CRM again; the second is tombstoned with `attached_to` (its data stays,
 * so the attach is reversible). Same person but not clearly the same capture: a hint, two conversations.
 */
async function attachSameCapture(o: {
  jobs: JobRunner;
  tx: Tx;
  leadId: string;
  eventOf: (id: string) => Promise<EventRow | null>;
}): Promise<{ attachedTo?: string; possible?: string } | null> {
  const { tx, leadId } = o;
  const t = tx.ctx.tenantId;
  const r = await tx.q(
    `select c.id,
            (_lc_norm_text(c.raw_qr) is not null and _lc_norm_text(c.raw_qr) = _lc_norm_text(l.raw_qr))
            or (lower(_lc_norm_text(c.contact ->> 'email')) = lower(_lc_norm_text(l.contact ->> 'email'))
                and not _lc_is_role_address(l.tenant_id, lower(_lc_norm_text(l.contact ->> 'email')))
                and _lc_names_compatible(c.contact ->> 'firstName', c.contact ->> 'lastName', l.contact ->> 'firstName', l.contact ->> 'lastName')) as clear
     from lead l join lead c on c.tenant_id = l.tenant_id and c.event_id = l.event_id and c.captured_by_principal = l.captured_by_principal
       and c.captured_device = l.captured_device and c.id <> l.id
     where l.tenant_id = $1 and l.id = $2 and l.attached_to is null and l.deleted_at is null
       and c.deleted_at is null and c.erased_at is null and c.attached_to is null and c.source <> l.source and c.status <> 'discarded'
       and (c.captured_at, c.id) < (l.captured_at, l.id) and l.captured_at - c.captured_at <= $3 * interval '1 millisecond'
       and ((_lc_norm_text(c.raw_qr) is not null and _lc_norm_text(c.raw_qr) = _lc_norm_text(l.raw_qr))
            or lower(_lc_norm_text(c.contact ->> 'email')) = lower(_lc_norm_text(l.contact ->> 'email'))
            or (c.person_id is not null and c.person_id = l.person_id))
     order by 2 desc, c.captured_at desc, c.id limit 1`,
    [t, leadId, SAME_CAPTURE_WINDOW_MS],
  );
  const hit = r.rows[0];
  if (!hit) return null;
  if (!hit.clear) return { possible: hit.id as string };
  const into = hit.id as string;
  const rows = (
    await tx.q("select * from lead where tenant_id = $1 and id = any($2::uuid[]) for update", [t, [into, leadId]])
  ).rows;
  const c = rows.find((x) => x.id === into)!;
  const src = rows.find((x) => x.id === leadId)!;
  const hlc = serverNow();
  const stamps: Record<string, string> = {};
  const empty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
  const contact = { ...(c.contact ?? {}) } as Record<string, unknown>;
  for (const [k, v] of Object.entries((src.contact ?? {}) as Record<string, unknown>))
    if (empty(contact[k]) && !empty(v)) {
      contact[k] = v;
      stamps[`contact.${k}`] = hlc;
    }
  const answers = { ...(c.answers ?? {}) } as Record<string, unknown>;
  for (const [k, v] of Object.entries((src.answers ?? {}) as Record<string, unknown>))
    if (empty(answers[k]) && !empty(v)) {
      answers[k] = v;
      stamps[`answers.${k}`] = hlc;
    }
  const pick = (path: string, a: unknown, b: unknown) => (empty(a) && !empty(b) ? ((stamps[path] = hlc), b) : a);
  const rawQr = pick("rawQr", c.raw_qr, src.raw_qr);
  const rating = pick("rating", c.rating, src.rating);
  const contactType = pick("contactType", c.contact_type, src.contact_type);
  const visitorLanguage = pick("visitorLanguage", c.visitor_language, src.visitor_language);
  // both texts survive (the second capture's note is appended)
  const notes =
    !empty(c.notes) && !empty(src.notes)
      ? ((stamps.notes = hlc), `${String(c.notes).trim()}\n${String(src.notes).trim()}`)
      : pick("notes", c.notes, src.notes);
  if (Object.keys(stamps).length) {
    await tx.q(
      `update lead set contact = $3, answers = $4, raw_qr = $5, rating = $6, contact_type = $7, visitor_language = $8, notes = $9,
         field_hlc = field_hlc || $10::jsonb, updated_at = now(), version = version + 1
       where tenant_id = $1 and id = $2`,
      [
        t,
        into,
        contact,
        answers,
        rawQr ?? null,
        rating ?? null,
        contactType ?? null,
        visitorLanguage ?? null,
        notes ?? null,
        JSON.stringify(stamps),
      ],
    );
  }
  await tx.q(
    "update note_entry set lead_id = $3, updated_at = now() where tenant_id = $1 and lead_id = $2 and origin = 'device' and deleted_at is null",
    [t, leadId, into],
  );
  await tx.q(
    `update lead set attached_to = $3, deleted_at = now(), field_hlc = field_hlc || jsonb_build_object('deletedAt', $4::text), updated_at = now(), version = version + 1
     where tenant_id = $1 and id = $2`,
    [t, leadId, into, hlc],
  );
  // The first conversation changed: score again, and to the CRM again when it was completed
  if (Object.keys(stamps).length) {
    const row = (await tx.q("select * from lead where tenant_id = $1 and id = $2", [t, into])).rows[0];
    const ev = await o.eventOf(row.event_id);
    const dl = toLead(row).lead;
    if (ev)
      await tx.q("update lead set score = $3, score_version = $4 where tenant_id = $1 and id = $2", [
        t,
        into,
        score(ev.questionnaire, dl).score,
        ev.questionnaireVersionId,
      ]);
    if (row.completed_at) {
      const st = (
        await tx.q("select status from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'", [t, into])
      ).rows[0]?.status;
      const changedContact = Object.keys(stamps)
        .filter((k) => k.startsWith("contact."))
        .map((k) => k.slice(8));
      if (st === "synced") await requeueAfterEdit(o.jobs, tx, dl, row.trace_id, changedContact);
      else {
        await setSync(tx, into, { status: "pending" });
        await enqueueSync(o.jobs, tx, dl, row.trace_id);
      }
    }
  }
  await tx.audit("lead.attached", "lead", leadId, { into, rule: "same_capture", fields: Object.keys(stamps).sort() });
  return { attachedTo: into };
}
// @relation(US-208, scope=range_end)
