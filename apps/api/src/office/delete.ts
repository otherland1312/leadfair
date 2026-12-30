// @relation(US-315, scope=file)
// Remove junk and test conversations in the console. The conversation goes from the grid,
// the phones (tombstone: the sync projection drops it) and the analytics; its personal values are erased
// (privacy/erasure.ts eraseLead, without suppressing the address). In the CRM, the admin may delete what
// leadfair wrote for it: the activity, update notes and note entries always; the contact only when no other
// conversation shares the record and leadfair created it (no CRM data from before). The dialog names the
// case before anything happens.
import type { Queryable, Tx } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { crmRecordCreatedByLeadfair, eraseLead, otherReportsOnRecord } from "../privacy/erasure.ts";

export type DeleteCase =
  /** never reached the CRM: removed everywhere */
  | "not_in_crm"
  /** in the CRM; the contact record also belongs to another conversation */
  | "contact_shared"
  /** in the CRM; the record existed before leadfair (only added to it) */
  | "contact_existing"
  /** in the CRM; leadfair created the record and nothing else refers to it */
  | "contact_ours";

export interface DeletePreview {
  leadId: string;
  name: string;
  case: DeleteCase;
  crm: string | null;
  /** other live conversations on the same CRM record */
  others: number;
  /** activity / notes / deal objects leadfair wrote for this conversation */
  written: number;
}

/** The case of one conversation, read-only (the same rules eraseLead applies when it propagates). */
export async function deleteCaseOf(q: Queryable, tenantId: string, leadId: string): Promise<DeletePreview | null> {
  const l = (
    await q.query("select id, contact from lead where tenant_id = $1 and id = $2 and deleted_at is null", [
      tenantId,
      leadId,
    ])
  ).rows[0];
  if (!l) return null;
  const name =
    [l.contact?.firstName, l.contact?.lastName].filter(Boolean).join(" ") ||
    l.contact?.company ||
    l.contact?.email ||
    "";
  const s = (
    await q.query(
      "select integration_key, crm_id, action from lead_sync where tenant_id = $1 and lead_id = $2 and target = 'crm'",
      [tenantId, leadId],
    )
  ).rows[0];
  const written = Number(
    (
      await q.query(
        `select count(*)::int as n from crm_link where tenant_id = $1 and committed_at is not null and crm_id is not null and action = 'created'
           and not ('deleted' = any(coalesce(patched, '{}'))) and not ('gone' = any(coalesce(patched, '{}')))
           and (idem_key = $2 || ':activity' or idem_key like $2 || ':activity:upd:%' or idem_key like $2 || ':note:%')`,
        [tenantId, leadId],
      )
    ).rows[0]?.n ?? 0,
  );
  const kind = !s?.integration_key
    ? null
    : s.integration_key === "fake"
      ? "fake"
      : ((
          await q.query("select kind from integration where tenant_id = $1 and id::text = $2", [
            tenantId,
            s.integration_key,
          ])
        ).rows[0]?.kind ?? null);
  if (!s?.crm_id || !s.integration_key) return { leadId, name, case: "not_in_crm", crm: kind, others: 0, written };
  // the same rules eraseLead applies (others not erased; created = the first CRM decision)
  const others = await otherReportsOnRecord(q, tenantId, s.integration_key, s.crm_id, leadId);
  const ours = await crmRecordCreatedByLeadfair(q, tenantId, s.integration_key, s.crm_id);
  const c: DeleteCase = others > 0 ? "contact_shared" : ours ? "contact_ours" : "contact_existing";
  return { leadId, name, case: c, crm: kind, others, written };
}

/**
 * Delete one conversation inside the caller's transaction. `crm = "delete_written"` queues the CRM objects
 * leadfair wrote (and the contact in case contact_ours) for deletion through the connector; "keep" leaves
 * the CRM untouched.
 */
export async function deleteConversation(
  tx: Tx,
  jobs: JobRunner,
  leadId: string,
  o: { crm: "keep" | "delete_written"; hashKey: string },
) {
  const before = await deleteCaseOf(tx.client, tx.ctx.tenantId, leadId);
  if (!before) return null;
  const r = await eraseLead(tx, jobs, leadId, {
    propagate: o.crm === "delete_written",
    reason: "console",
    hashKey: o.hashKey,
    suppress: false,
  });
  await tx.audit("lead.deleted", "lead", leadId, {
    via: "console",
    case: before.case,
    crm: o.crm,
    crmQueued: r.crm.queued,
  });
  return { ...before, crmQueued: r.crm.queued };
}
