// Jobs of the open platform: webhook delivery + drain (SPEC-18) and API exports (SPEC-17).
// Registered by the API process (in-process worker), the standalone worker and the test harness.
import type { Db } from "@leadfair/db";
import { egressFetch, type EgressFetch } from "@leadfair/egress";
import type { JobRunner } from "@leadfair/jobs";
import type { Keyring } from "../crm/secrets.ts";
import {
  JOB_WEBHOOK_MAINTENANCE,
  registerWebhookJobs,
  WEBHOOK_POOL,
  webhookEgressFromEnv,
  type Clock,
  type DeliveryLimits,
  type RetryPolicy,
  type WebhookDeliverer,
} from "../webhooks/deliver.ts";
import { runMaintenance } from "../webhooks/maintenance.ts";
import { registerExportJob } from "./exports.ts";

export interface OpenPlatformJobDeps {
  db: Db;
  jobs: JobRunner;
  keyring: Keyring;
  /** egress-guarded fetch for deliveries (default: webhookEgressFromEnv) */
  fetch?: EgressFetch;
  clock?: Clock;
  retry?: Partial<RetryPolicy>;
  limits?: Partial<DeliveryLimits>;
  /** schedule the maintenance job every minute (default true; test harnesses call it directly) */
  maintenanceCron?: boolean;
}

export function registerOpenPlatformJobs(d: OpenPlatformJobDeps): WebhookDeliverer {
  registerExportJob(d);
  const deliverer = registerWebhookJobs({
    db: d.db,
    jobs: d.jobs,
    keyring: d.keyring,
    fetch: d.fetch ?? egressFetch(webhookEgressFromEnv()),
    ...(d.clock ? { clock: d.clock } : {}),
    ...(d.retry ? { retry: d.retry } : {}),
    ...(d.limits ? { limits: d.limits } : {}),
  });
  // export purge, delivery sweeper and retention, every minute
  d.jobs.register(JOB_WEBHOOK_MAINTENANCE, async () => void (await runMaintenance(d.db, deliverer)), {
    pool: WEBHOOK_POOL,
    ...(d.maintenanceCron === false ? {} : { cron: "* * * * *" }),
  });
  return deliverer;
}
