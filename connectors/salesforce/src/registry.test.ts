import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorRegistry, StaticToken } from "@leadfair/connector-sdk";
import { salesforce } from "./index.ts";

test("the salesforce definition registers and builds a connector of its kind", () => {
  const r = new ConnectorRegistry();
  r.register(salesforce);
  const def = r.require("salesforce");
  assert.ok(def.templates[def.defaultMode]);
  const c = def.create({ tokens: new StaticToken("t"), instanceUrl: async () => "https://acme.my.salesforce.com" });
  assert.equal(c.kind, "salesforce");
  assert.deepEqual(c.limits(), def.limits);
  const flow = def.oauth?.({ clientId: "id", clientSecret: "s", redirectUri: "https://app.example/cb" }, {});
  assert.equal(flow?.kind, "salesforce");
});

test("Salesforce deep links need an instance URL and a valid record id", () => {
  const ref = { object: "Lead", id: "00Q000000000001AAA" };
  assert.equal(
    salesforce.recordUrl?.(ref, "https://acme.my.salesforce.com/"),
    "https://acme.my.salesforce.com/lightning/r/Lead/00Q000000000001AAA/view",
  );
  assert.equal(salesforce.recordUrl?.(ref, null), null);
  assert.equal(salesforce.recordUrl?.({ object: "Lead", id: "../x" }, "https://acme.my.salesforce.com"), null);
});
