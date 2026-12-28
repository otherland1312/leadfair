// Maintenance job of the open platform (graphile cron, every minute, webhook pool). Independent of
// API traffic; visits every workspace (maintenance_tenants()) and works in that workspace's RLS
// context, one short transaction each:
//   - expired export files are purged (content nulled, status expired)
//   - open deliveries whose job died are re-enqueued (sweepDeliveries)
//   - retention: terminal deliveries, their attempts and webhook outbox rows older than
//     WEBHOOK_RETENTION_DAYS (default 30) are deleted; expired Idempotency-Key records too
import type { Db } from "@leadfair/db";
import { log } from "../obs/log.ts";
import { sweepDeliveries, type WebhookDeliverer } from "./deliver.ts";

export interface MaintenanceStats {
  tenants: number;
  exportsPurged: number;
  deliveriesRequeued: number;
  retentionDeleted: number;
}

export interface MaintenanceOptions {
  /** an open delivery this long overdue counts as orphaned (default 2 min) */
  sweepGraceMs?: number;
  retentionDays?: number;
  /** only these workspaces (tests) */
  tenants?: string[];
}

const sys = (tenantId: string) => ({ tenantId, actor: { type: "system" as const, id: "maintenance" } });

export async function runMaintenance(
  db: Db,
  deliverer: WebhookDeliverer,
  o: MaintenanceOptions = {},
): Promise<MaintenanceStats> {
  const days = o.retentionDays ?? Number(process.env.WEBHOOK_RETENTION_DAYS ?? 30);
  const all = (await db.unscoped("select * from maintenance_tenants()", [])).rows.map(
    (r) => r.maintenance_tenants as string,
  );
  const tenants = o.tenants ? all.filter((t) => o.tenants!.includes(t)) : all;
  const st: MaintenanceStats = {
    tenants: tenants.length,
    exportsPurged: 0,
    deliveriesRequeued: 0,
    retentionDeleted: 0,
  };
  for (const t of tenants) {
    try {
      await db.command(sys(t), async (tx) => {
        st.exportsPurged +=
          (
            await tx.q(
              "update api_export set status = 'expired', content = null where tenant_id = $1 and status = 'ready' and expires_at <= now()",
              [t],
            )
          ).rowCount ?? 0;
        st.deliveriesRequeued += await sweepDeliveries(deliverer, tx, o.sweepGraceMs);
        const cut = `${days} days`;
        const old = (
          await tx.q(
            "select id from webhook_delivery where tenant_id = $1 and status in ('succeeded', 'dead') and created_at < now() - $2::interval order by created_at limit 5000",
            [t, cut],
          )
        ).rows.map((r) => r.id);
        if (old.length) {
          await tx.q("delete from webhook_attempt where tenant_id = $1 and delivery_id = any($2)", [t, old]);
          st.retentionDeleted +=
            (await tx.q("delete from webhook_delivery where tenant_id = $1 and id = any($2)", [t, old])).rowCount ?? 0;
        }
        await tx.q(
          `delete from outbox_event o where o.tenant_id = $1 and o.event_id is not null and o.created_at < now() - $2::interval
             and not exists (select 1 from webhook_delivery d where d.tenant_id = o.tenant_id and d.outbox_id = o.id)`,
          [t, cut],
        );
        await tx.q(
          "delete from api_export where tenant_id = $1 and status in ('expired', 'failed') and created_at < now() - $2::interval",
          [t, cut],
        );
        await tx.q("delete from api_idempotency where tenant_id = $1 and expires_at < now()", [t]);
      });
    } catch (e) {
      log("error", "maintenance failed for a workspace", { tenantId: t, err: (e as Error).message });
    }
  }
  return st;
}
