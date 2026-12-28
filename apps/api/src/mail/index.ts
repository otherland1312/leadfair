// Mail subsystem wiring: sending domains, mail policy + DOI overview, public DOI pages,
// provider notifications, and the jobs (DOI, reminder, notice, sweep, CRM consent update). Called
// from followup/routes.ts so the shared wiring stays unchanged.
import type { App, RouteHelpers } from "../http/index.ts";
import { registerDomainRoutes } from "./domains.ts";
import { registerDoiPublicRoutes, registerMailJobs, registerMailPolicyRoutes, type MailDeps } from "./doi.ts";
import { registerMailEventRoutes } from "./events.ts";

export type { MailDeps } from "./doi.ts";

export function registerMailRoutes(app: App, d: MailDeps, h: RouteHelpers) {
  registerDomainRoutes(app, d, h, d.domains);
  registerMailPolicyRoutes(app, d, h);
  registerDoiPublicRoutes(app, d);
  registerMailEventRoutes(app, d);
}

export { registerMailJobs };
