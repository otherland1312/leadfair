// @relation(REQ-F-062, REQ-F-063, REQ-F-061, REQ-F-002, scope=file)
// Edge cases of the Salesforce connector:
// Create never overwrites; duplicate-safe create without an external id;
// Task marker never truncated; person first; batch duplicates; instance and login hosts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { ConnectorError, MemoryJournal, StaticToken, syncLead, syncMany } from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import {
  SALESFORCE_CONTACT_TEMPLATE,
  SALESFORCE_LEAD_TEMPLATE,
  SF_EXTERNAL_ID,
  SalesforceConnector,
  assertSalesforceHost,
  salesforce,
  salesforceOAuth,
} from "./index.ts";
import { SalesforceSimulator } from "./simulator.ts";

const clock = { now: () => Date.now(), sleep: async () => {} };
const NOW = "2026-11-27T10:00:00.000Z";
function setup(ext: boolean) {
  const sim = new SalesforceSimulator(ext ? { externalIdField: SF_EXTERNAL_ID } : {});
  const connector = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("s")),
    instanceUrl: sim.instanceUrl,
    fetch: sim.fetch,
    clock,
  });
  return { sim, connector };
}
const noExt = (t: typeof SALESFORCE_LEAD_TEMPLATE) =>
  MappingDoc.parse({ ...t, objects: t.objects.map((o) => ({ ...o, externalIdField: undefined })) });

// @relation(REQ-F-063, scope=range_start)
test("a record that already carries our external id is complemented, never overwritten", async () => {
  const { sim, connector } = setup(true);
  const l = canonicalLead("aa11bb22", NOW, 1);
  const C = "11111111-1111-4111-8111-111111111111";
  const pre = await connector.create("Lead", {
    LastName: "Other",
    FirstName: "Corrected",
    Company: "X",
    Email: "fixed@corp.example",
    Title: "CTO",
  });
  sim.records.Lead!.get(pre.id)![SF_EXTERNAL_ID] = C;
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    { key: l.id, lead: l, entityKeys: { person: C } },
  );
  const rec = sim.records.Lead!.get(pre.id)!;
  assert.equal(r.status === "synced" && r.person.action, "updated");
  assert.deepEqual(
    [rec.FirstName, rec.Title, rec.Email, rec.LastName],
    ["Corrected", "CTO", "fixed@corp.example", "Other"],
  );
  assert.equal(sim.list("Lead").length, 1);
  assert.ok(
    !sim.log.some((x) => x.method === "PATCH" && x.path.includes(`/${SF_EXTERNAL_ID}/`)),
    "no upsert-by-external-id",
  );
});
// @relation(REQ-F-063, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("the unique external-id field rejects a second create; the record is linked", async () => {
  const { sim, connector } = setup(true);
  const first = await connector.create(
    "Lead",
    { LastName: "A", Company: "B" },
    { externalId: { field: SF_EXTERNAL_ID, value: "k1" } },
  );
  await assert.rejects(
    connector.create("Lead", { LastName: "A2", Company: "B2" }, { externalId: { field: SF_EXTERNAL_ID, value: "K1" } }),
    (e: unknown) => e instanceof ConnectorError && e.duplicates[0]?.id === first.id,
  );
  assert.equal(sim.list("Lead").length, 1, "external ids are case-insensitive in Salesforce");
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("Lead mode without external id: last name + company only, lost create -> no duplicate", async () => {
  const { sim, connector } = setup(false);
  let lose = true;
  sim.chaos = (op) =>
    (op.startsWith("POST /composite") || op === "POST /sobjects/Lead") && lose ? ((lose = false), "lost") : undefined;
  const j = new MemoryJournal();
  const l = canonicalLead("ee55ff66", NOW, 3, {
    email: undefined,
    firstName: undefined,
    phone: undefined,
    website: undefined,
  });
  const mapping = noExt(SALESFORCE_LEAD_TEMPLATE);
  await assert.rejects(syncLead({ connector, journal: j, mapping }, { key: l.id, lead: l }));
  const r = await syncLead({ connector, journal: j, mapping }, { key: l.id, lead: l });
  assert.equal(r.status, "synced");
  assert.deepEqual([sim.list("Lead").length, sim.list("Task").length], [1, 1]);
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("a long event name never cuts the Task marker off; a lost Task is found again", async () => {
  const { sim, connector } = setup(true);
  const l = canonicalLead("ab12cd34", NOW, 4);
  l.event.name = "X".repeat(240);
  let n = 0;
  sim.chaos = (op) =>
    op === "POST /sobjects/Task" && n++ === 0 ? "lost" : op.startsWith("POST /composite") ? "error503" : undefined;
  const j = new MemoryJournal();
  for (let i = 0; i < 4; i++) {
    try {
      await syncLead(
        { connector, journal: j, mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
        { key: l.id, lead: l },
      );
      break;
    } catch {
      /* nothing to do */
    }
  }
  assert.equal(sim.list("Task").length, 1);
  assert.match(String(sim.list("Task")[0]!.Subject), /\[lc-[0-9a-f]{12}\]$/);
  assert.ok(String(sim.list("Task")[0]!.Subject).length <= 255);
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a known Contact keeps its Account: no orphan Account is created for a vaguer company name", async () => {
  const { sim, connector } = setup(true);
  const acc = await connector.create("Account", { Name: "Robert Bosch GmbH" });
  const l = canonicalLead("b0b0b0b0", NOW, 5, { company: "Bosch", website: undefined });
  await connector.create("Contact", {
    LastName: l.contact.lastName!,
    FirstName: l.contact.firstName!,
    Email: l.contact.email!,
    AccountId: acc.id,
  });
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_CONTACT_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(r.status, "synced");
  assert.equal(sim.list("Account").length, 1, "no second Account");
  assert.equal(r.status === "synced" && r.organization?.ref.id, acc.id);
  assert.equal(sim.list("Task")[0]!.WhatId, acc.id);
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a duplicate rule inside an sObject Collections batch goes the single-record way (review), not the error queue", async () => {
  const { sim, connector } = setup(true);
  sim.duplicateRules.Lead = "block";
  await connector.create("Lead", { LastName: "Other", Company: "Elsewhere", Phone: "+495117777777" });
  const a = canonicalLead("c0c0c0c0", NOW, 6, { phone: "+49 511 7777777", firstName: "Zora", lastName: "Unrelated" });
  const b = canonicalLead("c0c0c0c0", NOW, 7);
  const out = await syncMany(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_LEAD_TEMPLATE) },
    [a, b].map((l) => ({ key: l.id, lead: l })),
  );
  const byKey: Record<string, any> = Object.fromEntries(out.map((r) => [r.key, r]));
  assert.ok("outcome" in byKey[a.id]! && byKey[a.id]!.outcome.status === "review", JSON.stringify(byKey[a.id]));
  assert.ok("outcome" in byKey[b.id]! && byKey[b.id]!.outcome.status === "synced");
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a duplicate rule on update (complement) leads to review, not a terminal error", async () => {
  const { sim, connector } = setup(true);
  sim.duplicateRules.Contact = "block";
  const l = canonicalLead("d1d1d1d1", NOW, 8, { phone: "+49 511 5555555" });
  await connector.create("Contact", { LastName: "Holder", FirstName: "Phone", Phone: "+495115555555" });
  await connector.create("Contact", {
    LastName: l.contact.lastName!,
    FirstName: l.contact.firstName!,
    Email: l.contact.email!,
  });
  sim.duplicateRules.Contact = "block";
  const r = await syncLead(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_CONTACT_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(r.status, "review", JSON.stringify(r));
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("only Salesforce login and My Domain hosts over HTTPS are accepted", async () => {
  for (const ok of [
    "https://login.salesforce.com",
    "https://test.salesforce.com",
    "https://acme.my.salesforce.com",
    "https://acme--uat.sandbox.my.salesforce.com",
  ])
    assert.doesNotThrow(() => assertSalesforceHost(ok), ok);
  for (const bad of [
    "http://login.salesforce.com",
    "https://attacker-site.force.com",
    "https://acme.my.salesforce-sites.com",
    "https://x.secure.force.com",
    "https://salesforce.com",
    "https://evil.example/.salesforce.com",
    "https://a.salesforce.com.evil.example",
    "https://acme.my.salesforce.com:8443",
    "https://u:p@acme.my.salesforce.com",
    "https://acme.my.salesforce.com/x",
    "https://acme.my.salesforce.com#",
    "http://169.254.169.254/latest/meta-data#",
    "https://na1.salesforce.com",
  ]) {
    assert.throws(() => assertSalesforceHost(bad), /Salesforce host/, bad);
  }
  // the client secret is posted to the login host: an Experience Cloud site host is refused there too
  for (const loginUrl of ["https://attacker-site.force.com", "https://acme.my.salesforce-sites.com"]) {
    assert.throws(
      () => salesforceOAuth({ clientId: "a", clientSecret: "b", redirectUri: "https://x/cb" }, { loginUrl }),
      /Salesforce host/,
    );
    assert.throws(() => salesforce.loginUrl!.check(loginUrl), /Salesforce host/);
  }
  assert.equal(salesforce.loginUrl!.check("https://Acme.my.salesforce.com"), "https://acme.my.salesforce.com");
  // a token response pointing elsewhere is refused
  const sim = new SalesforceSimulator();
  const orig = sim.fetch;
  const evil: typeof sim.fetch = async (url, init) => {
    const r = await orig(url, init);
    if (!String(url).includes("/services/oauth2/token")) return r;
    const j: any = await r.json();
    j.instance_url = "http://169.254.169.254/latest/meta-data#";
    return new Response(JSON.stringify(j), { status: r.status });
  };
  const flow = salesforceOAuth(
    { clientId: sim.clientId, clientSecret: sim.clientSecret, redirectUri: "https://x/cb" },
    { loginUrl: "https://test.salesforce.com", fetch: evil },
  );
  await assert.rejects(flow.exchange("sim-auth-code", "v"), /Salesforce host/);
  const c = new SalesforceConnector({
    tokens: new StaticToken("t"),
    instanceUrl: "http://169.254.169.254/x#",
    fetch: async () => new Response("{}"),
  });
  await assert.rejects(c.get("Lead", "00Q000000000001AAA", ["Id"]), /Salesforce host/);
});
// @relation(REQ-F-002, scope=range_end)

test("a blank company or name adds no LIKE condition that matches every record", async () => {
  const sim = new SalesforceSimulator();
  const seen: string[] = [];
  const fetch = (async (u: string, i?: RequestInit) => (
    seen.push(decodeURIComponent(String(u)).replace(/\+/g, " ")),
    sim.fetch(u, i)
  )) as typeof sim.fetch;
  const c = new SalesforceConnector({
    tokens: new StaticToken(sim.registerToken("sess")),
    instanceUrl: sim.instanceUrl,
    fetch,
  });
  const spec = {
    matchFields: { lastName: "LastName", firstName: "FirstName", company: "Company", name: "Name" },
    fields: ["Id"],
  };
  await c.search("Lead", { lastName: "Muster", firstName: "Erika", company: "   " }, spec);
  assert.deepEqual(await c.search("Account", { name: " " }, spec), [], "nothing left to search by: no request");
  assert.equal(seen.length, 1);
  assert.ok(!/LIKE/.test(seen[0]!) && /FirstName = 'Erika'/.test(seen[0]!), seen[0]);
});
