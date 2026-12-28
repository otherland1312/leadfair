import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorRegistry, StaticToken } from "@leadfair/connector-sdk";
import { hubspot } from "./index.ts";

test("the hubspot definition registers and builds a connector of its kind", () => {
  const r = new ConnectorRegistry();
  r.register(hubspot);
  const def = r.require("hubspot");
  assert.ok(def.templates[def.defaultMode]);
  const c = def.create({ tokens: new StaticToken("t"), instanceUrl: async () => "https://acme.my.salesforce.com" });
  assert.equal(c.kind, "hubspot");
  assert.deepEqual(c.limits(), def.limits);
  const flow = def.oauth?.({ clientId: "id", clientSecret: "s", redirectUri: "https://app.example/cb" }, {});
  assert.equal(flow?.kind, "hubspot");
});
