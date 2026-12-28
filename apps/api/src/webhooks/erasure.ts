// Erasure of a lead's webhook trail (SPEC-24 x SPEC-18). The outbox rows of the
// lead's events carry its id, event and states (thin payloads), the deliveries and attempts
// record that they went to the workspace's receivers. On erasure they are deleted, pending ones
// included: the lead no longer exists, so nothing about it is sent later (a receiver that fetches
// /v1/leads/{id} gets 404). Called by crm/erasure.ts eraseLeadCrmData() in the erasure transaction.
// Lock order as in the deliverer (deliveries first, FOR UPDATE), so a running claim or record
// either finishes before the delete or finds its delivery gone.
import type { Tx } from "@leadfair/db";

export async function eraseLeadWebhooks(tx: Tx, leadId: string) {
  const t = tx.ctx.tenantId;
  const outbox = (
    await tx.q<{ id: string }>(
      "select id from outbox_event where tenant_id = $1 and aggregate_id = $2 and type like 'lead.%'",
      [t, leadId],
    )
  ).rows.map((r) => r.id);
  if (!outbox.length) return { outboxEvents: 0, deliveries: 0, attempts: 0 };
  const deliveries = (
    await tx.q<{ id: string }>(
      "select id from webhook_delivery where tenant_id = $1 and outbox_id = any($2::bigint[]) order by id for update",
      [t, outbox],
    )
  ).rows.map((r) => r.id);
  const attempts = deliveries.length
    ? ((
        await tx.q("delete from webhook_attempt where tenant_id = $1 and delivery_id = any($2::uuid[])", [
          t,
          deliveries,
        ])
      ).rowCount ?? 0)
    : 0;
  if (deliveries.length)
    await tx.q("delete from webhook_delivery where tenant_id = $1 and id = any($2::uuid[])", [t, deliveries]);
  const outboxEvents =
    (await tx.q("delete from outbox_event where tenant_id = $1 and id = any($2::bigint[])", [t, outbox])).rowCount ?? 0;
  return { outboxEvents, deliveries: deliveries.length, attempts };
}
