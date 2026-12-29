// Erasure hook for the personal-data copies the CRM module (and the /v1 export files) add (REQ-NF-04x / SPEC-24).
// The data-subject route and the retention scheduler call eraseLeadCrmData() inside the same
// transaction that erases the lead row itself. Records in the customer's CRM are the customer's and
// are not touched (the CRM is their system of record).
//
// Retention (scheduled by the retention sweeper, documented here): decided review items and sync_attempt rows 90 days;
// oauth_state 1 hour after expiry (purged on every OAuth start); disconnected integrations hold no
// secret (cleared on disconnect and replace).
import type { Tx } from "@leadfair/db";
import { eraseLeadExports } from "../v1/exports.ts";
import { eraseLeadWebhooks } from "../webhooks/erasure.ts";

/** Every table with a column that can hold personal data, and what erasure does with it. */
export const CRM_PII_PLAN = {
  contact: "deleted when no other report belongs to it (else kept: it is the other reports' contact)",
  organization: "deleted when no contact or report refers to it any more",
  lead_entity: "deleted",
  match_key: "deleted with its contact / organization",
  crm_entity_link: "deleted with its contact / organization",
  review_item:
    "the lead's own items deleted; candidates naming the contact (or its CRM records) scrubbed in other items",
  sync_attempt: "deleted (messages may quote CRM error text with values)",
  lead_sync: "reason and error detail cleared",
  sync_latency: "deleted",
  crm_link: "the lead's journal steps deleted (ids only)",
  match_decision: "kept: pseudonymous ids, scores and match levels only, no values (append-only)",
  lead: "the lead row itself (DSAR route)",
  // sync and extraction tables: erased with the lead by their own paths
  extraction_run:
    "deleted with the lead (eraseExtractionRuns): provenance, confidence and keyed value hashes, no values",
  conflict_log: "deleted with its lead (trigger); large values and card images are only hashed",
  sync_mutation: "kept: mutation ids and result codes only, no values",
  badge_scan: "badge payload with the lead row (DSAR route)",
  tenant_secret: "not personal: workspace provider credentials (encrypted, write-only)",
  integration: "not personal: workspace configuration (name of the connection)",
  tenant: "not personal: workspace",
  event: "not personal: event configuration",
  questionnaire: "not personal: questionnaire definition",
  api_key: "not personal: key name",
  crm_schema_cache: "not personal: CRM field definitions",
  // open platform (/v1 exports and webhooks)
  api_export: "deleted when the file holds the lead (lead_ids; files are sealed and expire after 24 h)",
  outbox_event: "thin event data, ids and states only, no contact values; a lead's events are deleted with it",
  webhook_delivery:
    "ids, states and error classes only; the payload is the outbox event's; deleted with the lead's events",
  webhook_attempt: "status codes, error classes and latencies, never response bodies; deleted with the delivery",
  webhook_subscription: "not personal: endpoint URL, description and sealed secret of the workspace",
  api_idempotency: "kept until expiry: principal, request hash and resource id only, no bodies",
} as const;
export const CRM_PII_TABLES = Object.keys(CRM_PII_PLAN) as (keyof typeof CRM_PII_PLAN)[];

/**
 * the CRM objects leadfair created for this conversation besides the person record
 * (activity, conversation-update notes, one note per entry) and, with the person's last conversation,
 * the deals of the person. Queued in crm_erasure (deleted by privacy.crm_erase through the connector)
 * when the erasure propagates (DSAR); listed as not_applicable otherwise (retention is local).
 */
async function queueCreatedObjects(
  tx: Tx,
  leadId: string,
  contactIds: string[],
  o: { propagate: boolean; dsarId?: string },
) {
  const t = tx.ctx.tenantId;
  const rows = (
    await tx.q(
      `select integration, remote_object, crm_id from crm_link
     where tenant_id = $1 and committed_at is not null and crm_id is not null and action = 'created' and not ('deleted' = any(coalesce(patched, '{}'))) and not ('gone' = any(coalesce(patched, '{}')))
       and (idem_key = $2 || ':activity' or idem_key like $2 || ':activity:upd:%' or idem_key like $2 || ':note:%' or (idem_key like 'deal:%' and split_part(idem_key, ':', 2) = any($3::text[])))`,
      [t, leadId, contactIds],
    )
  ).rows;
  let queued = 0;
  for (const r of rows) {
    if (
      !/^[A-Za-z0-9_]{1,80}$/.test(r.remote_object ?? "") ||
      !/^[A-Za-z0-9_.:-]{1,128}$/.test(r.crm_id) ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(r.integration)
    )
      continue;
    const kind =
      r.integration === "fake"
        ? "fake"
        : ((await tx.q("select kind from integration where tenant_id = $1 and id::text = $2", [t, r.integration]))
            .rows[0]?.kind ?? "unknown");
    const status = o.propagate ? "pending" : "not_applicable";
    const id = (
      await tx.q(
        `insert into crm_erasure (tenant_id, dsar_id, integration_key, integration_kind, remote_object, remote_id, status, detail) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (tenant_id, integration_key, remote_object, remote_id) do nothing returning id`,
        [
          t,
          o.dsarId ?? null,
          r.integration,
          kind,
          r.remote_object,
          r.crm_id,
          status,
          o.propagate
            ? "created by leadfair for this conversation (activity, note or deal)"
            : "retention deletion is local; the CRM is the customer's system of record",
        ],
      )
    ).rows[0]?.id as string | undefined;
    if (id && o.propagate) {
      const ns = (await tx.q("select coalesce(nullif(current_setting('app.job_ns', true), ''), 'lf') as ns")).rows[0]
        .ns as string;
      await tx.q("select graphile_worker.lc_add_job($1, $2::json, null, null, 5, $3)", [
        `${ns}.privacy.crm_erase`,
        JSON.stringify({ tenantId: t, erasureId: id }),
        `${ns}.crm-erase:${id}`,
      ]);
      queued++;
    }
  }
  return queued;
}

export async function eraseLeadCrmData(tx: Tx, leadId: string, o: { propagate?: boolean; dsarId?: string } = {}) {
  const t = tx.ctx.tenantId;
  // the contacts whose last conversation this is take their deals with them
  const lastOf = (
    await tx.q(
      "select le.contact_id from lead_entity le where le.tenant_id = $1 and le.lead_id = $2 and not exists (select 1 from lead_entity x where x.tenant_id = le.tenant_id and x.contact_id = le.contact_id and x.lead_id <> le.lead_id)",
      [t, leadId],
    )
  ).rows.map((r) => r.contact_id as string);
  const crmObjects = await queueCreatedObjects(tx, leadId, lastOf, {
    propagate: o.propagate ?? false,
    ...(o.dsarId ? { dsarId: o.dsarId } : {}),
  });
  if (lastOf.length)
    await tx.q(
      "delete from crm_link where tenant_id = $1 and idem_key like 'deal:%' and split_part(idem_key, ':', 2) = any($2::text[])",
      [t, lastOf],
    );
  const ents = (
    await tx.q("delete from lead_entity where tenant_id = $1 and lead_id = $2 returning contact_id, organization_id", [
      t,
      leadId,
    ])
  ).rows;
  let contacts = 0;
  let organizations = 0;
  for (const e of ents) {
    const others = (
      await tx.q("select 1 from lead_entity where tenant_id = $1 and contact_id = $2 limit 1", [t, e.contact_id])
    ).rowCount;
    if (!others) {
      // scrub this contact (and its CRM records) out of other review proposals first
      const refs = (
        await tx.q(
          "select remote_id from crm_entity_link where tenant_id = $1 and entity = 'contact' and entity_id = $2",
          [t, e.contact_id],
        )
      ).rows.map((r) => r.remote_id as string);
      await tx.q(
        `update review_item set proposal = jsonb_set(proposal, '{candidates}', coalesce((
           select jsonb_agg(case when c->>'contactId' = $2 or (c->'ref'->>'id') = any($3) then jsonb_build_object('erased', true, 'score', c->'score') else c end)
           from jsonb_array_elements(proposal->'candidates') c), '[]'::jsonb)), updated_at = now()
         where tenant_id = $1 and proposal ? 'candidates'`,
        [t, e.contact_id, refs],
      );
      await tx.q("delete from match_key where tenant_id = $1 and entity = 'contact' and entity_id = $2", [
        t,
        e.contact_id,
      ]);
      await tx.q("delete from crm_entity_link where tenant_id = $1 and entity = 'contact' and entity_id = $2", [
        t,
        e.contact_id,
      ]);
      await tx.q("update contact set merged_into = null where tenant_id = $1 and merged_into = $2", [t, e.contact_id]);
      contacts += (await tx.q("delete from contact where tenant_id = $1 and id = $2", [t, e.contact_id])).rowCount ?? 0;
    }
    if (e.organization_id) {
      const used = (
        await tx.q(
          "select 1 from lead_entity where tenant_id = $1 and organization_id = $2 union all select 1 from contact where tenant_id = $1 and organization_id = $2 limit 1",
          [t, e.organization_id],
        )
      ).rowCount;
      if (!used) {
        await tx.q("delete from match_key where tenant_id = $1 and entity = 'organization' and entity_id = $2", [
          t,
          e.organization_id,
        ]);
        await tx.q("delete from crm_entity_link where tenant_id = $1 and entity = 'organization' and entity_id = $2", [
          t,
          e.organization_id,
        ]);
        organizations +=
          (await tx.q("delete from organization where tenant_id = $1 and id = $2", [t, e.organization_id])).rowCount ??
          0;
      }
    }
  }
  const reviewItems =
    (await tx.q("delete from review_item where tenant_id = $1 and subject_id = $2", [t, leadId])).rowCount ?? 0;
  const attempts =
    (await tx.q("delete from sync_attempt where tenant_id = $1 and lead_id = $2", [t, leadId])).rowCount ?? 0;
  await tx.q(
    "update lead_sync set reason = null, error_detail = null, edited_fields = null where tenant_id = $1 and lead_id = $2",
    [t, leadId],
  );
  await tx.q("delete from sync_latency where tenant_id = $1 and lead_id = $2", [t, leadId]);
  await tx.q("delete from crm_link where tenant_id = $1 and idem_key like $2", [t, `${leadId}:%`]);
  const exports = await eraseLeadExports(tx, leadId);
  const webhooks = await eraseLeadWebhooks(tx, leadId);
  await tx.audit("lead.crm_data_erased", "lead", leadId, {
    contacts,
    organizations,
    reviewItems,
    attempts,
    exports,
    webhookEvents: webhooks.outboxEvents,
    webhookDeliveries: webhooks.deliveries,
    crmObjectsQueued: crmObjects,
  });
  return { contacts, organizations, reviewItems, attempts, exports, webhooks, crmObjects };
}
