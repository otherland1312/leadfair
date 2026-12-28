import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorRegistry, FAKE_TEMPLATE, FakeCrm, type ConnectorDefinition } from "./index.ts";

const fake: ConnectorDefinition = {
  kind: "fake",
  displayName: "Fake CRM",
  templates: { contact_company: FAKE_TEMPLATE },
  defaultMode: "contact_company",
  limits: new FakeCrm().limits(),
  create: () => new FakeCrm(),
};

test("a registered connector is found by kind and listed", () => {
  const r = new ConnectorRegistry();
  r.register(fake);
  assert.equal(r.get("fake"), fake);
  assert.equal(r.require("fake").displayName, "Fake CRM");
  assert.deepEqual(r.kinds(), ["fake"]);
  assert.equal(r.get("pipedrive"), undefined);
  assert.throws(() => r.require("pipedrive"), /no connector registered/);
});

test("a kind can be registered only once", () => {
  const r = new ConnectorRegistry();
  r.register(fake);
  assert.throws(() => r.register(fake), /already registered/);
});

test("the default mode must have a template", () => {
  const r = new ConnectorRegistry();
  assert.throws(() => r.register({ ...fake, defaultMode: "lead" }), /has no template/);
});
