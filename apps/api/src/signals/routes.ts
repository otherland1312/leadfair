// Signals wiring: the REST routes (push registration + switches + signal opens / dead letters, account
// recognition + key-account rule) and the jobs (account match, signals maintenance). One line each in app.ts,
// server.ts and worker.ts.
import type { Db } from "@leadfair/db";
import type { JobRunner } from "@leadfair/jobs";
import type { App, RouteHelpers } from "../http/index.ts";
import type { CrmResolver } from "../crm/resolver.ts";
import { registerAccountJobs } from "../accounts/jobs.ts";
import { registerAccountRoutes } from "../accounts/routes.ts";
import { registerPushRoutes } from "../push/routes.ts";
import { registerSignalsMaintenance } from "./maintenance.ts";

export function registerBoothRoutes(
  app: App,
  d: { db: Db; jobs: JobRunner; crm: CrmResolver; hashSecret: string; consoleUrl: string; dev: boolean },
  h: RouteHelpers,
) {
  registerPushRoutes(app, d, h);
  registerAccountRoutes(app, d, h);
}

export function registerBoothJobs(d: { db: Db; jobs: JobRunner; crm: CrmResolver; maintenanceCron?: boolean }) {
  registerAccountJobs(d);
  registerSignalsMaintenance({ db: d.db, jobs: d.jobs, ...(d.maintenanceCron === false ? { cron: false } : {}) });
}
