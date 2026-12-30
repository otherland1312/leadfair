// @relation(US-261-AC3, scope=file)
// top-lead rule: a conversation at the event's top rating level (rating switched off: server score
// >= TOP_SCORE) that is a sales contact (customer / prospect / not set) becomes one `top_lead` booth signal, once per
// conversation (dedupe key top_lead:<lead id>). Producer side of the booth-signal outbox: the emit hook in
// sync/apply.ts calls emitTopLead(tx, jobs, leadId) after a lead mutation is persisted, in the same transaction
// Pointer only: the signal holds the lead id and the capturer's first name.
import type { Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { SignalInput } from "@leadfair/domain";
import { emitSignal } from "../signals/dispatcher.ts";
import { firstNameOf } from "./address.ts";

/** the dashboard's "hot" threshold (dashboard/routes.ts: score >= 70) */
export const TOP_SCORE = 70;
const SALES_TYPES = new Set(["customer", "prospect"]);

/** The top_lead signal for a conversation, or null when it is not (yet) a top lead. */
export async function topLeadSignal(tx: Tx, leadId: string): Promise<SignalInput | null> {
  const r = (
    await tx.q(
      `select l.id, l.event_id, l.score, l.contact_type, l.captured_by_principal, l.captured_by, l.deleted_at, l.erased_at, l.completed_at,
              lc_rating_index(e.rating, l.rating) as level, coalesce((e.rating ->> 'enabled')::boolean, true) as rating_on,
              u.id as user_id, u.display_name, u.email
       from lead l join event e on e.tenant_id = l.tenant_id and e.id = l.event_id
         left join app_user u on l.captured_by_principal ~ '^user:[0-9a-f-]{36}$' and u.id = substr(l.captured_by_principal, 6)::uuid
       where l.tenant_id = $1 and l.id = $2`,
      [tx.ctx.tenantId, leadId],
    )
  ).rows[0];
  if (!r || r.deleted_at || r.erased_at) return null;
  if (r.contact_type && !SALES_TYPES.has(r.contact_type)) return null;
  const top = r.rating_on ? r.level === 0 : r.score !== null && Number(r.score) >= TOP_SCORE;
  if (!top) return null;
  return {
    kind: "top_lead",
    eventId: r.event_id,
    leadId: r.id,
    sourceId: r.id,
    actorUserId: r.user_id ?? null,
    actorLabel: firstNameOf(r.display_name, r.email) ?? firstNameOf(r.captured_by),
  };
}

/** Emit the top-lead signal when the conversation qualifies (idempotent: once per conversation). */
export async function emitTopLead(
  tx: Tx,
  jobs: JobRunner,
  leadId: string,
): Promise<{ id: string; created: boolean } | null> {
  const s = await topLeadSignal(tx, leadId);
  return s ? emitSignal(tx, jobs, s) : null;
}
