// Privacy jobs (SPEC-24): CRM-side erasure per record, the daily retention sweep (cron fan-out over
// tenant ids -> one job per tenant, so each sweep runs under its own tenant context and RLS).
import type { Db } from "@leadfair/db";
import type { JobPayload, JobRunner } from "@leadfair/jobs";
import { redactText } from "@leadfair/connector-sdk";
import type { CrmResolver } from "../crm/resolver.ts";
import { als, log } from "../obs/log.ts";
import { tenantHashKey } from "../repo.ts";
import { JOB_CRM_ERASE } from "./erasure.ts";
import { sweepTenant } from "./retention.ts";

export const JOB_RETENTION_FANOUT = "privacy.retention_fanout";
export const JOB_RETENTION_SWEEP = "privacy.retention_sweep";
/** 03:17 UTC daily */
export const RETENTION_CRON = "17 3 * * *";

export interface PrivacyJobDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  hashSecret: string;
}

export function registerPrivacyJobs(d: PrivacyJobDeps) {
  const sys = (tenantId: string, id: string) => ({ tenantId, actor: { type: "system" as const, id } });

  d.jobs.register(JOB_CRM_ERASE, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const { tenantId, erasureId } = p as Required<JobPayload>;
      const row = (
        await d.db.read(tenantId, (q) =>
          q.query("select * from crm_erasure where tenant_id = $1 and id = $2", [tenantId, erasureId]),
        )
      ).rows[0];
      if (!row || row.status !== "pending") return;
      const finish = (status: "done" | "failed", detail: string | null) =>
        d.db.command(sys(tenantId, JOB_CRM_ERASE), async (tx) => {
          await tx.q(
            "update crm_erasure set status = $3, detail = $4, attempts = attempts + 1, done_at = case when $3 = 'done' then now() else done_at end where tenant_id = $1 and id = $2",
            [tenantId, erasureId, status, detail],
          );
          await tx.audit(
            status === "done" ? "privacy.crm_record_erased" : "privacy.crm_erasure_failed",
            "crm_erasure",
            erasureId,
            {
              crm: row.integration_kind,
              object: row.remote_object,
              recordId: row.remote_id,
              ...(detail ? { detail } : {}),
            },
          );
        });
      // a failure before a result is recorded never leaves the row pending for good
      let crm: Awaited<ReturnType<CrmResolver["resolve"]>>;
      try {
        crm = await d.crm.resolve(tenantId);
      } catch (e) {
        if (!ctx.lastAttempt) throw new Error("crm erasure: the CRM connection could not be loaded");
        await finish("failed", "the CRM connection could not be loaded; retry from the console");
        return;
      }
      if (!crm || "blocked" in crm || crm.key !== row.integration_key) {
        // the integration that holds the record is gone or replaced: report it, an admin deletes by hand
        await finish(
          "failed",
          "the CRM connection that holds this record is no longer active; delete the record in the CRM by hand",
        );
        return;
      }
      try {
        if (crm.connector.gdprDelete) await crm.connector.gdprDelete(row.remote_object, row.remote_id);
        else await crm.connector.archive(row.remote_object, row.remote_id);
        await finish("done", null);
      } catch (e) {
        const msg = redactText(String((e as Error).message ?? e)).slice(0, 300);
        if (!ctx.lastAttempt) {
          log("warn", "crm erasure attempt failed; retrying", { attempt: ctx.attempt });
          throw e;
        }
        await finish("failed", msg);
      }
    }),
  );

  d.jobs.register(JOB_RETENTION_SWEEP, (p, ctx) =>
    als.run({ tenantId: p.tenantId, jobId: ctx.jobId }, async () => {
      const r = await sweepTenant(d.db, d.jobs, p.tenantId, tenantHashKey(d.hashSecret, p.tenantId));
      log("info", "retention sweep", { ...r });
    }),
  );

  // Cron: tenant ids only (SECURITY DEFINER lookup), one keyed job per tenant and day.
  d.jobs.register(JOB_RETENTION_FANOUT, async () => {
    const ids = (await d.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id as string);
    const day = new Date().toISOString().slice(0, 10);
    for (const tenantId of ids) {
      await d.db.command(sys(tenantId, JOB_RETENTION_FANOUT), (tx) =>
        d.jobs.enqueue(
          tx.client,
          JOB_RETENTION_SWEEP,
          { tenantId },
          { jobKey: `retention:${tenantId}:${day}`, maxAttempts: 3 },
        ),
      );
    }
    log("info", "retention fan-out", { tenants: ids.length });
  });
  d.jobs.schedule?.(JOB_RETENTION_FANOUT, RETENTION_CRON);
}
