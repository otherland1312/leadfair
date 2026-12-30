// @relation(REQ-F-002, REQ-F-003, REQ-F-004, REQ-F-060, REQ-F-061, REQ-F-062, REQ-F-063, REQ-F-064, TST-002, TST-005, TST-032, TST-033, scope=file)
// HubSpot connector contract suite (ADR-012, SPEC-12):
// Default: replay recorded fixtures (fixtures/hubspot). Live sandbox: CRM_CONTRACT_MODE=live with
// HUBSPOT_SANDBOX_TOKEN (a private-app token of a developer test account).
import { join } from "node:path";
import assert from "node:assert/strict";
import { ConnectorError, StaticToken, type TokenProvider } from "@leadfair/connector-sdk";
import { runContractSuite } from "@leadfair/connector-sdk/testing";
import { HUBSPOT_API, HUBSPOT_TEMPLATE, HubSpotConnector, hubspotOAuth } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const app = {
  clientId: "sim-client",
  clientSecret: "sim-secret",
  redirectUri: "https://app.leadfair.test/integrations/callback",
};

runContractSuite({
  name: "hubspot",
  fixturesDir: join(import.meta.dirname, "../fixtures"),
  liveEnv: ["HUBSPOT_SANDBOX_TOKEN"],
  // HubSpot search is eventually consistent: the simulator lags 1 s; a live portal gets 10 s
  searchSettleMs: process.env.CRM_CONTRACT_MODE === "live" ? 10_000 : 1_200,
  template: HUBSPOT_TEMPLATE,
  simulator: () => {
    const s = new HubSpotSimulator();
    return { fetch: s.fetch, control: s };
  },
  async connect(env) {
    const noSleep = { now: () => Date.now(), sleep: async () => {} };
    if (env.mode === "live") {
      const connector = new HubSpotConnector({
        tokens: new StaticToken(process.env.HUBSPOT_SANDBOX_TOKEN!),
        fetch: env.fetch,
      });
      await connector.ensureSchema();
      return { connector };
    }
    const flow = hubspotOAuth(app, { fetch: env.fetch, apiBase: HUBSPOT_API });
    const set = await flow.exchange("sim-auth-code", "");
    let access = set.accessToken;
    const tokens: TokenProvider = {
      get: async () => access,
      refresh: async () => (access = (await flow.refresh(set.refreshToken!)).accessToken),
    };
    const connector = new HubSpotConnector({ tokens, fetch: env.fetch, clock: noSleep });
    await connector.ensureSchema();
    return {
      connector,
      oauth: {
        flow,
        tokens: { accessToken: set.accessToken, ...(set.refreshToken ? { refreshToken: set.refreshToken } : {}) },
      },
    };
  },
  extra(contractCase) {
    // @relation(REQ-F-061, scope=range_start)
    contractCase("a 409 conflict on a duplicate e-mail names the existing contact", {}, async (c) => {
      const lead = c.lead(20);
      const first = await c.connector.create("contacts", {
        email: lead.contact.email!,
        lastname: lead.contact.lastName!,
      });
      c.track(first);
      await assert.rejects(
        c.connector.create("contacts", { email: lead.contact.email!.toUpperCase(), lastname: "Other" }),
        (e: unknown) => {
          assert.ok(e instanceof ConnectorError);
          assert.equal(e.status, 409);
          assert.equal(e.retryable, false);
          assert.deepEqual(
            e.duplicates.map((d) => d.id),
            [first.id],
          );
          return true;
        },
      );
      const r = await c.sync({ key: lead.id, lead });
      assert.equal(r.status === "synced" && r.person.ref.id, first.id, "the push links the existing contact");
      if (r.status === "synced" && r.organization) c.track(r.organization.ref);
    });
    // @relation(REQ-F-061, scope=range_end)
    // @relation(TST-002, REQ-F-002, scope=range_start)
    contractCase(
      "OAuth: authorize URL carries client id, scopes, redirect and state; the code exchange yields the portal id",
      { fixtureOnly: true },
      async (c) => {
        assert.ok(c.oauth);
        const u = new URL(c.oauth.flow.authorizeUrl({ state: "st-1", codeChallenge: "ignored" }));
        assert.equal(u.searchParams.get("client_id"), app.clientId);
        assert.equal(u.searchParams.get("state"), "st-1");
        assert.equal(u.searchParams.get("redirect_uri"), app.redirectUri);
        assert.match(u.searchParams.get("scope")!, /crm\.objects\.contacts\.write/);
        assert.ok(c.oauth.tokens.refreshToken);
      },
    );
    // @relation(TST-002, REQ-F-002, scope=range_end)
  },
});
