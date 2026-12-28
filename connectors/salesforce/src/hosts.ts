// Salesforce endpoints and the host allowlist for login and instance URLs.
import { ConnectorError } from "@leadfair/connector-sdk";

export const SF_LOGIN = "https://login.salesforce.com";
export const SF_SANDBOX_LOGIN = "https://test.salesforce.com";
export const SF_API_VERSION = "v62.0";
export const SF_EXTERNAL_ID = "Leadfair_Id__c";
export const SF_SCOPES = ["api", "refresh_token"];

/**
 * The only Salesforce hosts we talk to: the login endpoints and org instance URLs. HTTPS only, no
 * userinfo, port, path, query or fragment; exactly login.salesforce.com, test.salesforce.com or a
 * My Domain (*.my.salesforce.com, sandboxes included). Experience Cloud site hosts
 * (*.my.salesforce-sites.com) are refused: they serve customer-built pages, and the operator's client
 * secret is posted to the login host. Returns the normalised origin.
 */
export function assertSalesforceHost(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ConnectorError(`Salesforce host not allowed: ${JSON.stringify(url.slice(0, 80))}`, false, undefined, {
      code: "BAD_HOST",
    });
  }
  const label = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
  const host = u.hostname.toLowerCase();
  const ok =
    u.protocol === "https:" &&
    !u.username &&
    !u.password &&
    !u.port &&
    (u.pathname === "/" || u.pathname === "") &&
    !u.search &&
    !u.hash &&
    !/[?#@]/.test(url.replace(/^https:\/\//, "")) &&
    (host === "login.salesforce.com" ||
      host === "test.salesforce.com" ||
      new RegExp(`^(${label}\\.)+my\\.salesforce\\.com$`).test(host));
  if (!ok)
    throw new ConnectorError(`Salesforce host not allowed: ${JSON.stringify(url.slice(0, 80))}`, false, undefined, {
      code: "BAD_HOST",
    });
  return `https://${host}`;
}
