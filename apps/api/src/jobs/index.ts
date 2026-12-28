// The job registry: every background job of the API, registered once by server.ts (in-process worker)
// and worker.ts (standalone worker). A new job type adds one line here.
import type { Db } from "@leadfair/db";
import type { Extractor } from "@leadfair/extraction";
import type { JobRunner } from "@leadfair/jobs";
import { keyAccountOwnerResolver } from "../accounts/owner-resolver.ts";
import { registerSetupJobs } from "../badge-setup/checklist.ts";
import { crmLicenceGate } from "../billing/entitlements.ts";
import { registerBillingJobs } from "../billing/reconcile.ts";
import { publicOrigin, type ServiceConfig } from "../config/service.ts";
import type { CrmResolver } from "../crm/resolver.ts";
import { registerFollowUpJobs } from "../followup/routes.ts";
import type { ServerKeys } from "../keys.ts";
import { registerPrivacyJobs } from "../privacy/jobs.ts";
import { followUpLimits } from "../routes.ts";
import { signalChannels } from "../signals/channels.ts";
import { registerSignalJobs } from "../signals/dispatcher.ts";
import { registerBoothJobs } from "../signals/routes.ts";
import { registerBadgeJobs } from "../sync/badge.ts";
import { registerTeamsJobs } from "../teams/delivery.ts";
import { registerOpenPlatformJobs } from "../v1/jobs.ts";
import { incidentFromEnv, registerJobs } from "./pipeline.ts";

export interface JobRegistryDeps {
  db: Db;
  jobs: JobRunner;
  crm: CrmResolver;
  extractor: Extractor;
  keys: ServerKeys;
  service: ServiceConfig;
  /** CRM pushes wait for a licence (config/index.ts AppConfig.licenceGate; hosted edition only) */
  licenceGate: boolean;
}

/** The jobs of the service features: privacy, follow-up mail, console setup and, when hosted, billing. */
export function registerServiceJobs(
  d: { db: Db; jobs: JobRunner; crm: CrmResolver; hashSecret: string; keys: ServerKeys },
  service: ServiceConfig,
) {
  registerPrivacyJobs(d);
  registerFollowUpJobs({
    db: d.db,
    jobs: d.jobs,
    crm: d.crm,
    hashSecret: d.hashSecret,
    dkimKey: d.keys.derive("dkim"),
    mail: service.mail,
    fromAddress: service.mailFrom,
    publicUrl: publicOrigin(service.consoleUrl),
    limits: followUpLimits({ edition: service.edition, service }),
  });
  if (service.edition === "hosted")
    registerBillingJobs({ db: d.db, jobs: d.jobs, catalogue: service.catalogue, stripe: service.stripe });
  registerSetupJobs({
    db: d.db,
    jobs: d.jobs,
    mail: service.mail,
    mailFrom: service.mailFrom,
    consoleUrl: service.consoleUrl,
  });
}

export function registerAllJobs(d: JobRegistryDeps) {
  const { db, jobs, crm, service } = d;
  const hashSecret = d.keys.hashSecret;
  const keyring = crm.cfg.keyring;
  const mail = { mail: service.mail, mailFrom: service.mailFrom, consoleUrl: service.consoleUrl };
  registerJobs({
    db,
    jobs,
    crm,
    extractor: d.extractor,
    hashSecret,
    ...mail,
    ...(d.licenceGate ? { licence: crmLicenceGate(service.catalogue) } : {}),
    ...incidentFromEnv(),
  });
  registerBadgeJobs({ db, jobs, secretsKey: d.keys.derive("tenant-secrets") });
  registerServiceJobs({ db, jobs, crm, hashSecret, keys: d.keys }, service);
  registerOpenPlatformJobs({ db, jobs, keyring });
  const channels = signalChannels(process.env, {
    db,
    mail: service.mail,
    mailFrom: service.mailFrom,
    publicUrl: publicOrigin(service.consoleUrl),
    hashSecret,
  });
  registerSignalJobs({ db, jobs, channels });
  registerTeamsJobs({ db, jobs, keyring, ...mail, ownerResolver: keyAccountOwnerResolver(db) });
  registerBoothJobs({ db, jobs, crm });
}
