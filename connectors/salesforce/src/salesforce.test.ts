// @relation(REQ-F-002, REQ-F-003, REQ-F-061, REQ-F-062, REQ-F-063, TST-004, scope=file)
// Salesforce connector unit tests against the simulator: default mapping presets.
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTACT_FIELD_KEYS, MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  MemoryJournal,
  StaticToken,
  compatibleTargets,
  dryRun,
  syncLead,
  syncMany,
  type CanonicalLead,
} from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import {
  SALESFORCE_CONTACT_TEMPLATE,
  SALESFORCE_LEAD_TEMPLATE,
  SF_EXTERNAL_ID,
  SalesforceConnector,
  salesforceOAuth,
  sfError,
  sfFieldType,
  soqlString,
} from "./index.ts";
import { SalesforceSimulator, parseSoql } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
function setup(ext = true) {
  const sim = new SalesforceSimulator(ext ? { externalIdField: SF_EXTERNAL_ID } : {});
  const connector = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("sess")),
    instanceUrl: sim.instanceUrl,
    fetch: sim.fetch,
    clock: noSleep,
  });
  return { sim, connector };
}
const lead = (n: number, over: Partial<CanonicalLead["contact"]> = {}) =>
  canonicalLead("5f5f5f5f", "2026-11-27T10:00:00.000Z", n, over);
const strip = (t: typeof SALESFORCE_LEAD_TEMPLATE) =>
  MappingDoc.parse({ ...t, objects: t.objects.map((o) => ({ ...o, externalIdField: undefined })) });

// @relation(TST-004, REQ-F-003, scope=range_start)
test("both Salesforce presets map every standard contact field and pass the dry-run", async () => {
  const { connector } = setup();
  const schema = await connector.describe(["Lead", "Contact", "Account", "Task"]);
  for (const t of [SALESFORCE_LEAD_TEMPLATE, SALESFORCE_CONTACT_TEMPLATE]) {
    const m = MappingDoc.parse(t);
    const sources = new Set(m.objects.flatMap((o) => o.fields.map((f) => f.source)));
    for (const k of CONTACT_FIELD_KEYS)
      if (!(k === "website" && m.mode === "contact_account"))
        assert.ok(sources.has(`contact.${k}`), `${m.mode}: contact.${k}`);
    assert.deepEqual(dryRun(m, schema, lead(1)).issues, [], m.mode);
  }
  const leadFields = schema.objects.find((o) => o.name === "Lead")!.fields;
  assert.ok(compatibleTargets("number", leadFields).includes("NumberOfEmployees"));
  assert.ok(!compatibleTargets("boolean", leadFields).includes("NumberOfEmployees"));
  assert.ok(compatibleTargets("picklist", leadFields).includes("Rating"));
  assert.ok(!compatibleTargets("string", leadFields).includes("OwnerId"), "references are not mapping targets");
});
// @relation(TST-004, REQ-F-003, scope=range_end)

test("describe: required = not nillable, createable, no default; booleans and defaulted fields are not required", async () => {
  const { connector } = setup();
  const s = await connector.describe(["Lead"]);
  const req = s.objects[0]!.fields.filter((f) => f.required)
    .map((f) => f.name)
    .sort();
  assert.deepEqual(req, ["Company", "LastName"]);
  assert.equal(sfFieldType("currency"), "number");
  assert.equal(sfFieldType("combobox"), "string");
});

test("SOQL literals are escaped; the simulator parses what the connector emits", () => {
  assert.equal(soqlString("O'Brien \\ x"), "'O\\'Brien \\\\ x'");
  assert.equal(soqlString("50%_off", true), "'50\\%\\_off'");
  const q = parseSoql(
    `SELECT Id, Email FROM Lead WHERE (Email = 'a@b.example' OR (LastName = 'O\\'Brien' AND Company LIKE 'Acme%')) AND IsConverted = false LIMIT 5`,
  );
  assert.equal(q.from, "Lead");
  assert.equal(q.where({ Id: "1", Email: "x", LastName: "o'brien", Company: "ACME GmbH", IsConverted: false }), true);
  assert.equal(q.where({ Id: "1", Email: "A@B.example", IsConverted: true }), false);
});

// @relation(REQ-F-060, scope=range_start)
test("Lead mode: one Composite request creates the Lead and the Task", async () => {
  const { sim, connector } = setup();
  const l = lead(1);
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(r.status, "synced");
  assert.equal(sim.log.filter((x) => x.path.endsWith("/composite")).length, 1);
  const [ld] = sim.list("Lead");
  assert.equal(ld!.LeadSource, "Trade Show");
  assert.equal(ld![SF_EXTERNAL_ID], l.id);
  const [task] = sim.list("Task");
  assert.equal(task!.WhoId, ld!.Id);
  assert.equal(task!.WhatId, undefined, "no WhatId on a Lead task");
  assert.equal(task!.Status, "Completed");
  assert.match(String(task!.Description), /Marketing email consent: yes/);
});
// @relation(REQ-F-060, scope=range_end)

// @relation(REQ-F-060, scope=range_start)
test("Contact + Account mode: Account, Contact with AccountId, Task with WhoId and WhatId", async () => {
  const { sim, connector } = setup();
  const l = lead(2);
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_CONTACT_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(r.status, "synced");
  const [acc] = sim.list("Account");
  const [con] = sim.list("Contact");
  const [task] = sim.list("Task");
  assert.equal(con!.AccountId, acc!.Id);
  assert.deepEqual([task!.WhoId, task!.WhatId], [con!.Id, acc!.Id]);
});
// @relation(REQ-F-060, scope=range_end)

// @relation(REQ-F-063, scope=range_start)
test("an existing Contact without Account gets the AccountId filled, its Title kept", async () => {
  const { sim, connector } = setup();
  const l = lead(3);
  await connector.create("Contact", { LastName: l.contact.lastName!, Email: l.contact.email!, Title: "Keep Me" });
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_CONTACT_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(r.status === "synced" && r.person.action, "updated");
  const [con] = sim.list("Contact");
  assert.equal(con!.Title, "Keep Me");
  assert.equal(con!.AccountId, sim.list("Account")[0]!.Id);
  assert.equal(sim.list("Contact").length, 1);
});
// @relation(REQ-F-063, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("without the external-id field, a lost Composite response is recovered by matching and the Task marker", async () => {
  const { sim, connector } = setup(false);
  const mapping = strip(SALESFORCE_CONTACT_TEMPLATE);
  let lose = true;
  sim.chaos = (op) => (op === "POST /composite" && lose ? ((lose = false), "lost") : undefined);
  const journal = new MemoryJournal();
  const l = lead(4);
  await assert.rejects(
    syncLead({ connector, journal, mapping }, { key: l.id, lead: l }),
    (e: unknown) => e instanceof ConnectorError && e.ambiguous,
  );
  const r = await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
  assert.equal(r.status, "synced");
  assert.deepEqual([sim.list("Account").length, sim.list("Contact").length, sim.list("Task").length], [1, 1, 1]);
  assert.equal(
    r.status === "synced" && r.activity?.replayed,
    true,
    "the Task from the lost attempt was found by its marker",
  );
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a human 'not a duplicate' decision bypasses an alert-only duplicate rule", async () => {
  const { sim, connector } = setup();
  sim.duplicateRules.Lead = "alert";
  const l = lead(5);
  await connector.create("Lead", { LastName: "Someone", Company: "Elsewhere", Phone: "+495110000001" });
  const withPhone = {
    ...l,
    contact: { ...l.contact, phone: "+49 511 0000001", firstName: "Nobody", lastName: "Alike" },
  };
  const r1 = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    { key: l.id, lead: withPhone },
  );
  assert.equal(r1.status, "review");
  const r2 = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    { key: l.id, lead: withPhone, decisions: { person: { action: "create", allowDuplicate: true } } },
  );
  assert.equal(r2.status, "synced");
  assert.equal(sim.list("Lead").length, 2);
});
// @relation(REQ-F-061, scope=range_end)

test("errors: REQUEST_LIMIT_EXCEEDED is a rate limit, UNABLE_TO_LOCK_ROW is retryable, validation is not", () => {
  const lim = sfError("x", 403, [{ errorCode: "REQUEST_LIMIT_EXCEEDED", message: "TotalRequests Limit exceeded." }]);
  assert.deepEqual([lim.rateLimited, lim.retryable, lim.retryAfterMs], [true, true, 900_000]);
  assert.equal(sfError("x", 400, [{ errorCode: "UNABLE_TO_LOCK_ROW", message: "locked" }]).retryable, true);
  const v = sfError("x", 400, [
    { errorCode: "FIELD_CUSTOM_VALIDATION_EXCEPTION", message: "Phone must start with +", fields: ["Phone"] },
  ]);
  assert.deepEqual(
    [v.retryable, v.code, v.details[0]!.fields],
    [false, "FIELD_CUSTOM_VALIDATION_EXCEPTION", ["Phone"]],
  );
  assert.match(v.message, /Phone must start with \+/);
});

test("Sforce-Limit-Info at 98 % pauses the integration", async () => {
  const { sim, connector } = setup();
  sim.apiUsage = { used: 14_800, max: 15_000 };
  let paused = 0;
  const c2 = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("s2")),
    instanceUrl: sim.instanceUrl,
    fetch: sim.fetch,
    clock: noSleep,
    limiter: { acquire: async () => 0, pause: async (until) => void (paused = until) },
  });
  await c2.get("Lead", "00Q000000000999AAA", ["Id"]);
  assert.ok(paused > Date.now() + 14 * 60_000);
  void connector;
});

test("OAuth web-server flow with PKCE: the code is bound to the challenge; refresh keeps the refresh token", async () => {
  const sim = new SalesforceSimulator();
  const flow = salesforceOAuth(
    { clientId: sim.clientId, clientSecret: sim.clientSecret, redirectUri: "https://x/cb" },
    { loginUrl: "https://test.salesforce.com", fetch: sim.fetch },
  );
  const verifier = "a-long-random-verifier-0123456789abcdefghijklmnop";
  const code = sim.issueCode(createHash("sha256").update(verifier).digest("base64url"));
  await assert.rejects(flow.exchange(code, "wrong-verifier"), /invalid code verifier/);
  const set = await flow.exchange(code, verifier);
  assert.equal(set.instanceUrl, sim.instanceUrl);
  assert.equal(set.accountId, sim.orgId);
  const again = await flow.refresh(set.refreshToken!);
  assert.equal(again.refreshToken, set.refreshToken);
  assert.notEqual(again.accessToken, set.accessToken);
});

test("batch: sObject Collections inserts (never upserts) keep input order", async () => {
  const { sim, connector } = setup();
  const leads = [lead(10), lead(11), lead(12), lead(13)];
  const out = await syncMany(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    leads.map((l) => ({ key: l.id, lead: l })),
  );
  assert.ok(
    out.every((r) => "outcome" in r && r.outcome.status === "synced"),
    JSON.stringify(out),
  );
  assert.equal(sim.list("Lead").length, 4);
  for (const [i, r] of out.entries()) {
    if ("outcome" in r && r.outcome.status === "synced") {
      const id = r.outcome.person.ref.id;
      assert.equal(sim.list("Lead").find((x) => x.Id === id)![SF_EXTERNAL_ID], leads[i]!.id);
    }
  }
  assert.equal(
    sim.log.filter((x) => x.method === "POST" && x.path.endsWith("/composite/sobjects")).length,
    1,
    "one collections insert",
  );
});
