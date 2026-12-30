// @relation(US-261-AC2, scope=file)
// Teams Workflows webhook URLs: the allow-list of hosts a customer's flow URL may point at, and
// the shape check that runs when the URL is stored and again before every post (on top of the SSRF rules of
// egressFetch: https on 443, public addresses only, pinned connection, no redirects).
// Microsoft serves "When a Teams webhook request is received" flows from Logic Apps hosts
// (prod-NN.<region>.logic.azure.com) and, for newer flows, from Power Platform environment hosts
// (<env>.environment.api.powerplatform.com); both URLs carry the trigger signature as the `sig` query parameter
// (the URL is the only credential: a bearer secret). The retired Office 365 connector URLs (*.webhook.office.com)
// are refused with a hint. Assumed from Microsoft's current URL formats; to verify on the E3 test tenant.
import { checkUrl, EgressRefused, type EgressPolicy } from "./index.ts";

/** host suffixes of Teams Workflows trigger URLs (commercial cloud) */
export const WORKFLOWS_HOSTS: readonly string[] = [".logic.azure.com", ".environment.api.powerplatform.com"];

export interface WorkflowsPolicy extends Pick<EgressPolicy, "allowHttp" | "allowPrivate" | "allowPorts"> {
  /** development / tests only (refused in production by the caller): extra hosts, e.g. the mock server 127.0.0.1 */
  extraHosts?: readonly string[];
}

export class WorkflowsUrlRefused extends EgressRefused {
  /** stable reason code for the console (i18n) */
  readonly reason:
    | "not_a_url"
    | "not_https"
    | "host_not_allowed"
    | "office_connector"
    | "not_a_workflow"
    | "not_public"
    | "port_not_allowed"
    | "too_long";
  constructor(reason: WorkflowsUrlRefused["reason"], message: string) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Validate a pasted Workflows URL. Returns the parsed URL or throws WorkflowsUrlRefused with a reason code.
 * Production policy: https, port 443, hosts of WORKFLOWS_HOSTS, a `/workflows/` trigger path and a `sig` parameter.
 */
export function checkWorkflowsUrl(raw: string, policy: WorkflowsPolicy = {}): URL {
  const s = raw.trim();
  if (s.length > 2048) throw new WorkflowsUrlRefused("too_long", "URL longer than 2048 characters");
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new WorkflowsUrlRefused("not_a_url", "not a valid URL");
  }
  const host = u.hostname.toLowerCase();
  if (host.endsWith(".webhook.office.com") || host === "outlook.office.com")
    throw new WorkflowsUrlRefused(
      "office_connector",
      "an Office 365 connector URL (retired by Microsoft); create a Workflows flow instead",
    );
  const hosts = [...WORKFLOWS_HOSTS, ...(policy.extraHosts ?? [])];
  // production: 443 only; the dev / test overrides (http or private targets) allow any port unless one is given
  const ports = policy.allowPorts ?? (policy.allowHttp || policy.allowPrivate ? undefined : [443]);
  try {
    checkUrl(s, {
      allowHttp: policy.allowHttp,
      allowPrivate: policy.allowPrivate,
      allowHosts: hosts,
      ...(ports ? { allowPorts: ports } : {}),
    });
  } catch (e) {
    const m = (e as Error).message;
    if (/scheme/.test(m)) throw new WorkflowsUrlRefused("not_https", m);
    if (/allow-list/.test(m))
      throw new WorkflowsUrlRefused("host_not_allowed", "the host is not a Teams Workflows host");
    if (/port/.test(m)) throw new WorkflowsUrlRefused("port_not_allowed", m);
    if (/public/.test(m)) throw new WorkflowsUrlRefused("not_public", m);
    throw new WorkflowsUrlRefused("not_a_url", m);
  }
  // the labels in front of an allow-listed suffix must be real DNS labels (no empty label, no "_")
  const suffix = WORKFLOWS_HOSTS.find((x) => host.endsWith(x));
  if (suffix && !/^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host.slice(0, -suffix.length)))
    throw new WorkflowsUrlRefused("host_not_allowed", "the host is not a Teams Workflows host");
  if (
    !/^\/(powerautomate\/automations\/direct\/)?workflows\/[A-Za-z0-9-]+\/triggers\//.test(u.pathname) ||
    !u.searchParams.get("sig")
  )
    throw new WorkflowsUrlRefused(
      "not_a_workflow",
      "not a Workflows trigger URL (path /workflows/<id>/triggers/… with a sig parameter)",
    );
  return u;
}

/** the last 6 characters, the only part of the URL the console ever shows */
export const urlTail = (raw: string): string => raw.trim().slice(-6);
