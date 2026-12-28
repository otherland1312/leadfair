// Standalone job worker (graphile-worker). Same jobs as the in-process worker of server.ts.
import { loadConfig } from "./config/index.ts";
import { serviceConfigFromEnv } from "./config/service.ts";
import { registerAllJobs } from "./jobs/index.ts";
import { ServerKeys } from "./keys.ts";
import { log } from "./obs/log.ts";
import { makeCrm, makeDb, makeExtractor, makeJobs, makeJobsPool } from "./runtime.ts";

const config = loadConfig();
const keys = ServerKeys.fromEnv();
const db = makeDb();
const jobsPool = makeJobsPool();
const jobs = makeJobs(jobsPool);
const crm = makeCrm(db, keys);
registerAllJobs({
  db,
  jobs,
  crm,
  extractor: makeExtractor(db).extractor,
  keys,
  service: serviceConfigFromEnv(config.edition),
  licenceGate: config.licenceGate,
});
await jobs.start();
log("info", "LeadFair worker started", { edition: config.edition });
const stop = async () => {
  await jobs.stop();
  await jobsPool.end();
  await db.end();
  process.exit(0);
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
