// @relation(REQ-F-002, REQ-F-003, REQ-F-004, REQ-F-060, REQ-F-061, REQ-F-062, REQ-F-063, REQ-F-064, TST-002, TST-005, TST-032, TST-033, scope=file)
// Salesforce connector contract suite (ADR-012, SPEC-12), in both template modes:
// Default: replay recorded fixtures. Live: CRM_CONTRACT_MODE=live with a Developer/sandbox org that
// has the Leadfair_Id__c external-id field: SALESFORCE_SANDBOX_REFRESH_TOKEN, SALESFORCE_CLIENT_ID,
// SALESFORCE_CLIENT_SECRET (and SALESFORCE_SANDBOX_LOGIN_URL, default https://test.salesforce.com).
import { join } from "node:path";
import assert from "node:assert/strict";
import type { MappingDocInput } from "@leadfair/domain";
import { ConnectorError, type TokenProvider } from "@leadfair/connector-sdk";
import { runContractSuite, type ContractEnv } from "@leadfair/connector-sdk/testing";
import {
  SALESFORCE_CONTACT_TEMPLATE,
  SALESFORCE_LEAD_TEMPLATE,
  SF_EXTERNAL_ID,
  SF_SANDBOX_LOGIN,
  SalesforceConnector,
  salesforceOAuth,
} from "./index.ts";
import { SalesforceSimulator } from "./simulator.ts";

const LIVE_ENV = ["SALESFORCE_SANDBOX_REFRESH_TOKEN", "SALESFORCE_CLIENT_ID", "SALESFORCE_CLIENT_SECRET"];
const simApp = {
  clientId: "sim-sf-client",
  clientSecret: "sim-sf-secret",
  redirectUri: "https://app.leadfair.test/integrations/callback",
};

async function connect(env: ContractEnv) {
  const noSleep = { now: () => Date.now(), sleep: async () => {} };
  const live = env.mode === "live" || process.env.CRM_CONTRACT_TARGET === "sandbox";
  const app = live
    ? {
        clientId: process.env.SALESFORCE_CLIENT_ID!,
        clientSecret: process.env.SALESFORCE_CLIENT_SECRET!,
        redirectUri: simApp.redirectUri,
      }
    : simApp;
  const flow = salesforceOAuth(app, {
    loginUrl: process.env.SALESFORCE_SANDBOX_LOGIN_URL ?? SF_SANDBOX_LOGIN,
    fetch: env.fetch,
  });
  const set = live
    ? await flow.refresh(process.env.SALESFORCE_SANDBOX_REFRESH_TOKEN!)
    : await flow.exchange("sim-auth-code", "verifier-not-checked-for-this-code");
  let access = set.accessToken;
  const tokens: TokenProvider = {
    get: async () => access,
    refresh: async () => (access = (await flow.refresh(set.refreshToken!)).accessToken),
  };
  // the replayed instance URL is a placeholder; the host is not part of request matching
  const connector = new SalesforceConnector({
    tokens,
    instanceUrl: set.instanceUrl ?? "https://redacted.my.salesforce.com",
    fetch: env.fetch,
    clock: noSleep,
  });
  return {
    connector,
    oauth: {
      flow,
      tokens: { accessToken: set.accessToken, ...(set.refreshToken ? { refreshToken: set.refreshToken } : {}) },
    },
  };
}

const simulator = () => {
  const s = new SalesforceSimulator({ externalIdField: SF_EXTERNAL_ID });
  return { fetch: s.fetch, control: s };
};

for (const [mode, template] of [
  ["lead", SALESFORCE_LEAD_TEMPLATE],
  ["contact", SALESFORCE_CONTACT_TEMPLATE],
] as [string, MappingDocInput][]) {
  runContractSuite({
    name: `salesforce-${mode}`,
    fixturesDir: join(import.meta.dirname, "../fixtures", mode),
    liveEnv: LIVE_ENV,
    template,
    simulator,
    connect,
    extra:
      mode !== "lead"
        ? undefined
        : (contractCase) => {
            // @relation(REQ-F-061, scope=range_start)
            contractCase(
              "Lead mode: a person who is already a Contact gets the Task on the Contact, no Lead",
              {},
              async (c) => {
                const lead = c.lead(30);
                const contact = await c.connector.create("Contact", {
                  LastName: lead.contact.lastName!,
                  FirstName: lead.contact.firstName!,
                  Email: lead.contact.email!,
                });
                c.track(contact);
                const r = await c.sync({ key: lead.id, lead });
                assert.equal(r.status, "synced");
                if (r.status !== "synced") return;
                assert.deepEqual(r.person.ref, contact);
                assert.deepEqual(r.person.patched, [], "a Contact found in Lead mode is linked, never written");
                assert.ok(r.activity);
                const leads = await c.connector.search(
                  "Lead",
                  { email: lead.contact.email },
                  { fields: ["Email"], matchFields: { email: "Email" } },
                );
                assert.equal(leads.length, 0);
              },
            );
            // @relation(REQ-F-061, scope=range_end)
            // @relation(REQ-F-061, scope=range_start)
            contractCase(
              "a duplicate-rule response is scored: a strong match is linked, a weak one goes to review",
              { fixtureOnly: true },
              async (c) => {
                if (c.control instanceof SalesforceSimulator) c.control.duplicateRules.Lead = "block";
                // phone match the search does not look for; last name with a typo, another company
                const a = c.lead(31, { phone: "+49 511 7654321" });
                const existing = await c.connector.create("Lead", {
                  FirstName: a.contact.firstName!,
                  LastName: `${a.contact.lastName!}x`,
                  Company: "Other Holding AG",
                  Phone: "+495117654321",
                });
                c.track(existing);
                const r1 = await c.sync({ key: a.id, lead: a });
                assert.equal(r1.status, "synced", JSON.stringify(r1));
                if (r1.status === "synced") {
                  assert.equal(r1.person.ref.id, existing.id, "linked through the duplicate rule");
                  assert.equal(r1.person.match?.source, "crm_duplicate_rule");
                }
                // same phone, nothing else in common: the CRM says duplicate, our score says no -> human decides
                const b = c.lead(32, { phone: "+49 511 7654321", firstName: "Zacharias", lastName: "Quantz" });
                const r2 = await c.sync({ key: b.id, lead: b });
                assert.equal(r2.status, "review", JSON.stringify(r2));
                if (r2.status === "review") {
                  assert.match(r2.reason, /duplicate rule/);
                  assert.equal(r2.candidates[0]!.crmConfidence, 88);
                }
              },
            );
            // @relation(REQ-F-061, scope=range_end)
            // @relation(REQ-F-064, scope=range_start)
            contractCase(
              "a missing required field is reported per field with the Salesforce error code",
              {},
              async (c) => {
                await assert.rejects(c.connector.create("Lead", { FirstName: "Only" }), (e: unknown) => {
                  assert.ok(e instanceof ConnectorError);
                  assert.equal(e.code, "REQUIRED_FIELD_MISSING");
                  assert.equal(e.retryable, false);
                  assert.ok(e.details[0]?.fields?.includes("LastName"));
                  return true;
                });
              },
            );
            // @relation(REQ-F-064, scope=range_end)
            // @relation(TST-002, REQ-F-002, scope=range_start)
            contractCase(
              "OAuth: authorize URL uses PKCE (S256) and the web-server flow scopes",
              { fixtureOnly: true },
              async (c) => {
                const u = new URL(c.oauth!.flow.authorizeUrl({ state: "st-2", codeChallenge: "abc123" }));
                assert.equal(u.pathname, "/services/oauth2/authorize");
                assert.equal(u.searchParams.get("response_type"), "code");
                assert.equal(u.searchParams.get("code_challenge"), "abc123");
                assert.equal(u.searchParams.get("code_challenge_method"), "S256");
                assert.equal(u.searchParams.get("scope"), "api refresh_token");
              },
            );
            // @relation(TST-002, REQ-F-002, scope=range_end)
          },
  });
}
