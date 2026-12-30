// @relation(US-210-AC5, US-229, US-123, US-249-AC1, scope=file)
// Signals maintenance: hourly, per workspace (sched_tenant_ids):
//   - retention: booth signals older than SIGNAL_RETENTION_DAYS (default 30) are deleted with their deliveries, push
//     sends and opened marks (cascade); team-level counts are taken from the live rows, so nothing per person is kept;
//   - owner cache older than 24 h is deleted (privacy: the owner e-mail lives 24 h at most);
//   - push tokens of ended memberships (temporary staff after the event; removed members) and of sessions that
//     can no longer receive pushes (expired, revoked, upload-only) are deleted.
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import { OWNER_CACHE_MS } from "@leadfair/domain";
import { log } from "../obs/log.ts";

export const JOB_SIGNALS_MAINTENANCE = "signals.maintenance";

export interface MaintenanceStats {
  tenants: number;
  signalsDeleted: number;
  ownersDeleted: number;
  tokensDeleted: number;
}

export async function signalsMaintenance(
  db: Db,
  o: { tenants?: readonly string[]; retentionDays?: number } = {},
): Promise<MaintenanceStats> {
  const days = o.retentionDays ?? Number(process.env.SIGNAL_RETENTION_DAYS ?? 30);
  const all = (await db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
  const tenants = o.tenants ? all.filter((t) => o.tenants!.includes(t)) : all;
  const st: MaintenanceStats = { tenants: tenants.length, signalsDeleted: 0, ownersDeleted: 0, tokensDeleted: 0 };
  for (const t of tenants) {
    try {
      await db.command({ tenantId: t, actor: { type: "system", id: "signals-maintenance" } }, async (tx) => {
        st.signalsDeleted +=
          (
            await tx.q("delete from booth_signal where tenant_id = $1 and created_at < now() - $2 * interval '1 day'", [
              t,
              days,
            ])
          ).rowCount ?? 0;
        st.ownersDeleted +=
          (
            await tx.q(
              "delete from account_owner where tenant_id = $1 and fetched_at <= now() - $2 * interval '1 millisecond'",
              [t, OWNER_CACHE_MS],
            )
          ).rowCount ?? 0;
        const ended = await tx.q(
          `delete from push_token p where p.tenant_id = $1 and not exists (select 1 from membership m where m.tenant_id = p.tenant_id and m.user_id = p.user_id
             and (m.access_until is null or m.access_until > now()))`,
          [t],
        );
        const sessions = (
          await tx.q("select distinct session_id from push_token where tenant_id = $1 and session_id is not null", [t])
        ).rows.map((r) => r.session_id as string);
        let dead = 0;
        if (sessions.length) {
          const ids = (await tx.q("select session_id from push_dead_sessions($1::uuid[])", [sessions])).rows.map(
            (r) => r.session_id as string,
          );
          if (ids.length)
            dead =
              (await tx.q("delete from push_token where tenant_id = $1 and session_id = any($2::uuid[])", [t, ids]))
                .rowCount ?? 0;
        }
        st.tokensDeleted += (ended.rowCount ?? 0) + dead;
      });
    } catch (e) {
      log("warn", "signals maintenance failed for a workspace", { tenantId: t, err: (e as Error).name });
    }
  }
  return st;
}

export function registerSignalsMaintenance(d: { db: Db; jobs: JobRunner; cron?: boolean }) {
  d.jobs.register(
    JOB_SIGNALS_MAINTENANCE,
    async () => {
      const st = await signalsMaintenance(d.db);
      if (st.signalsDeleted || st.tokensDeleted || st.ownersDeleted) log("info", "signals maintenance", { ...st });
    },
    d.cron === false ? {} : { cron: "17 * * * *" },
  );
}
