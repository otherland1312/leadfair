// API + (by default) in-process job worker + static host for the console.
//   node --env-file=.env apps/api/src/server.ts       WORKER=off to run the worker separately (worker.ts)
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { devAuthExposed, loadConfig } from "./config/index.ts";
import { serviceConfigFromEnv } from "./config/service.ts";
import { registerAllJobs } from "./jobs/index.ts";
import { ServerKeys } from "./keys.ts";
import { log } from "./obs/log.ts";
import { devPhotoSources } from "./photos/source.ts";
import {
  makeAuth,
  makeCrm,
  makeDb,
  makeExtractor,
  makePromiseProposer,
  makeJobs,
  makeJobsPool,
  makeReadiness,
} from "./runtime.ts";

const config = loadConfig();
const keys = ServerKeys.fromEnv();
const db = makeDb();
const readiness = makeReadiness();
const jobsPool = makeJobsPool();
const jobs = makeJobs(jobsPool);
const crm = makeCrm(db, keys);
const { extractor, mode: llmMode } = makeExtractor(db);
const auth = makeAuth();
const service = serviceConfigFromEnv(config.edition);
registerAllJobs({ db, jobs, crm, extractor, keys, service, licenceGate: config.licenceGate });
const mode = { crm: `integrations; fallback ${crm.cfg.fallback}`, extraction: llmMode, auth: config.authMode };
const photoSources = devPhotoSources();
const app = createApp({
  db,
  jobs,
  crm,
  extractor,
  keys,
  edition: config.edition,
  promises: makePromiseProposer(db),
  auth: auth.providers,
  devAuth: auth.dev,
  memberIssuer: auth.memberIssuer,
  mode,
  ready: readiness.check,
  service,
  ...(photoSources ? { photoSources } : {}),
});
if (config.worker) await jobs.start();
const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host });
log("info", "LeadFair api listening", {
  port: config.port,
  host: config.host,
  edition: config.edition,
  mode,
  worker: config.worker,
});
if (devAuthExposed(config))
  log(
    "warn",
    "AUTH_MODE=dev on a non-loopback address: anyone who reaches this port can sign in as any e-mail address. Use AUTH_MODE=oidc, or HOST=127.0.0.1",
    { host: config.host },
  );

const shutdown = async () => {
  log("info", "shutting down");
  server.close();
  await jobs.stop();
  await jobsPool.end();
  await db.end();
  await readiness.end();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
