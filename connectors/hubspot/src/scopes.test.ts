// HubSpot owners and deals need their scopes; the simulator enforces them, so a missing
// scope cannot hide behind a permissive test double.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ConnectorError, StaticToken } from "@leadfair/connector-sdk";
import { HUBSPOT_OPTIONAL_SCOPES, HUBSPOT_SCOPES, HubSpotConnector } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
const setup = () => {
  const sim = new HubSpotSimulator({ externalIdProperty: true });
  return {
    sim,
    c: new HubSpotConnector({
      tokens: new StaticToken(sim.registerToken("pat-scopes")),
      fetch: sim.fetch,
      clock: noSleep,
    }),
  };
};

test("US-344 the app requests the owners scope (required) and the deal scopes (optional)", () => {
  assert.ok(HUBSPOT_SCOPES.includes("crm.objects.owners.read"));
  assert.ok(
    HUBSPOT_OPTIONAL_SCOPES.includes("crm.objects.deals.read") &&
      HUBSPOT_OPTIONAL_SCOPES.includes("crm.objects.deals.write"),
  );
});

test("US-344 without the owners scope the owner lookup is refused with 403 (not an empty answer)", async () => {
  const { sim, c } = setup();
  sim.owners.push({ id: "77", email: "m.schulz@kessler.test" });
  assert.equal(await c.findOwner("m.schulz@kessler.test"), "77");
  sim.grantedScopes.delete("crm.objects.owners.read");
  const c2 = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("pat-scopes-b")),
    fetch: sim.fetch,
    clock: noSleep,
  });
  await assert.rejects(
    c2.findOwner("m.schulz@kessler.test"),
    (e) => e instanceof ConnectorError && e.status === 403 && /MISSING|scope/i.test(e.message),
  );
});

test("US-208b without the deal scopes a deal create is refused (403, not retryable)", async () => {
  const { sim, c } = setup();
  sim.grantedScopes.delete("crm.objects.deals.write");
  const person = await c.create("contacts", { email: "d@deal.test", lastname: "Deal" });
  await assert.rejects(
    c.createDeal({ person }, { name: "Offer", fields: {}, marker: "lc-1", at: new Date().toISOString() }),
    (e) => e instanceof ConnectorError && e.status === 403 && !e.retryable,
  );
});
