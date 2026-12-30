// CRM connectors come from the registry: a connector the API was never written for (here "acme", a
// demo CRM behind a private-app token) connects, gets its default mapping and receives leads, with no
// change to the API or the database. Unknown kinds are refused.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { FAKE_TEMPLATE, FakeCrm, registerConnector } from "@leadfair/connector-sdk";
import { harness, type Harness } from "../helpers/harness.ts";

const acmeCrm = new FakeCrm();
registerConnector({
  kind: "acme",
  displayName: "Acme CRM",
  templates: { contact_company: FAKE_TEMPLATE },
  defaultMode: "contact_company",
  limits: { buckets: { burst: { capacity: 100, refillPerSec: 100 } }, maxInlineWaitMs: 1_000 },
  privateAppTokens: true,
  create: () => acmeCrm,
});

let h: Harness;
before(async () => {
  h = await harness({ edition: "selfhosted" });
});
after(() => h?.stop());

// @relation(REQ-F-003, scope=range_start)
describe("connector registry", () => {
  test("the console lists the registered connectors and how they connect", async () => {
    const ws = await h.workspace("ListCo");
    const list = (await h.call("GET", "/api/crm/connectors", { token: ws.ownerToken })).json as {
      kind: string;
      displayName: string;
      oauth: boolean;
      privateAppTokens: boolean;
    }[];
    assert.deepEqual(list.map((c) => c.kind).sort(), ["acme", "hubspot", "salesforce"]);
    const acme = list.find((c) => c.kind === "acme")!;
    assert.deepEqual([acme.displayName, acme.oauth, acme.privateAppTokens], ["Acme CRM", false, true]);
    assert.equal((await h.call("GET", "/api/crm/connectors", { token: ws.deviceKey })).status, 403);
  });

  test("a registered connector connects and receives leads without API or schema changes", async () => {
    const ws = await h.workspace("AcmeCo");
    const conn = await h.call("POST", "/api/integrations", {
      token: ws.ownerToken,
      body: { kind: "acme", auth: "private_app", token: "acme-token-123456" },
    });
    assert.equal(conn.status, 201, conn.text);
    assert.deepEqual(
      [conn.json.integration.kind, conn.json.integration.name, conn.json.mapping.active],
      ["acme", "Acme CRM", true],
    );
    const lead = h.lead(ws.eventId);
    assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead })).status, 200);
    await h.until(
      async () =>
        (await h.call("GET", `/api/leads/${lead.id}`, { token: ws.ownerToken })).json.sync?.status === "synced",
    );
    assert.equal(acmeCrm.records.get("contact")!.size, 1);
  });

  test("unknown kinds, modes and login hosts are refused", async () => {
    const ws = await h.workspace("BadCo");
    const post = (body: object) => h.call("POST", "/api/integrations", { token: ws.ownerToken, body });
    const unknown = await post({ kind: "pipedrive", auth: "private_app", token: "x".repeat(12) });
    assert.deepEqual([unknown.status, unknown.json.kinds?.includes("acme")], [400, true]);
    assert.equal((await post({ kind: "acme", auth: "private_app", token: "x".repeat(12), mode: "nope" })).status, 400);
    assert.equal(
      (await post({ kind: "acme", auth: "private_app", token: "x".repeat(12), loginUrl: "https://login.example" }))
        .status,
      400,
    );
    assert.equal(
      (await post({ kind: "salesforce", auth: "private_app", token: "x".repeat(12) })).status,
      400,
      "Salesforce has no private-app tokens",
    );
  });
});
// @relation(REQ-F-003, scope=range_end)
