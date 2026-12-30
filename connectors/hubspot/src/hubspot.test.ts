// @relation(REQ-F-002, REQ-F-003, REQ-F-061, REQ-F-062, REQ-F-063, TST-004, scope=file)
// HubSpot connector unit tests against the simulator (no network): default mapping preset.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTACT_FIELD_KEYS, MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  MemoryJournal,
  MemoryRateLimiter,
  StaticToken,
  compatibleTargets,
  dryRun,
  syncLead,
  syncMany,
  type CanonicalLead,
} from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import { HUBSPOT_LIMITS, HUBSPOT_TEMPLATE, HubSpotConnector, hubspotFieldType, noteHtml } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
function setup(o: { externalIdProperty?: boolean } = { externalIdProperty: true }) {
  const sim = new HubSpotSimulator(o);
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("pat-test")),
    fetch: sim.fetch,
    clock: noSleep,
  });
  return { sim, connector, mapping: MappingDoc.parse(HUBSPOT_TEMPLATE) };
}
const lead = (n: number, over: Partial<CanonicalLead["contact"]> = {}) =>
  canonicalLead("a1b2c3d4", "2026-11-27T10:00:00.000Z", n, over);

// @relation(TST-004, REQ-F-003, scope=range_start)
test("default HubSpot mapping covers every standard contact field and passes the dry-run", async () => {
  const { connector, mapping } = setup();
  const person = mapping.objects.find((o) => o.role === "person")!;
  const mapped = new Set(person.fields.map((f) => f.source));
  for (const k of CONTACT_FIELD_KEYS) assert.ok(mapped.has(`contact.${k}`), `contact.${k} is mapped`);
  const schema = await connector.describe(["contacts", "companies"]);
  assert.deepEqual(dryRun(mapping, schema, lead(1)).issues, []);
  // questionnaire fields map to compatible types only
  const contacts = schema.objects.find((o) => o.name === "contacts")!.fields;
  assert.ok(compatibleTargets("multipicklist", contacts).includes("booth_interest"));
  assert.ok(!compatibleTargets("multipicklist", contacts).includes("budget_eur"));
  assert.ok(compatibleTargets("number", contacts).includes("budget_eur"));
  assert.ok(!compatibleTargets("boolean", contacts).includes("budget_eur"));
});
// @relation(TST-004, REQ-F-003, scope=range_end)

test("HubSpot property types map to field types", () => {
  assert.equal(hubspotFieldType({ name: "x", type: "enumeration", fieldType: "checkbox" }), "multipicklist");
  assert.equal(hubspotFieldType({ name: "x", type: "enumeration", fieldType: "booleancheckbox" }), "boolean");
  assert.equal(hubspotFieldType({ name: "x", type: "enumeration", fieldType: "select" }), "picklist");
  assert.equal(hubspotFieldType({ name: "phone", type: "string", fieldType: "phonenumber" }), "phone");
  assert.equal(hubspotFieldType({ name: "email", type: "string", fieldType: "text" }), "email");
  assert.equal(hubspotFieldType({ name: "notes", type: "string", fieldType: "textarea" }), "textarea");
});

test("note bodies are escaped HTML with line breaks", () => {
  assert.equal(
    noteHtml({ subject: "A <b>", body: "x & y\nz" }),
    "<p><strong>A &lt;b&gt;</strong></p><p>x &amp; y<br>z</p>",
  );
});

// @relation(REQ-F-060, REQ-F-062, scope=range_start)
test("contact, company, association and note; the note holds the summary, consent and marker", async () => {
  const { sim, connector, mapping } = setup();
  const l = lead(1);
  const r = await syncLead({ connector, journal: new MemoryJournal(), mapping }, { key: l.id, lead: l });
  assert.equal(r.status, "synced");
  assert.equal(sim.list("contacts").length, 1);
  assert.equal(sim.list("companies").length, 1);
  const c = sim.list("contacts")[0]!;
  assert.equal(c.properties.lifecyclestage, "lead");
  assert.equal(c.properties.leadfair_id, l.id, "external id");
  assert.ok(
    sim.assoc.get(`contacts:${c.id}`)?.has(`companies:${sim.list("companies")[0]!.id}`),
    "contact associated with company",
  );
  const notes = sim.notesOf(c.id);
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.properties.hs_note_body!, /Marketing email consent: yes/);
  assert.match(notes[0]!.properties.hs_note_body!, /Interest: Drives, Sensors/);
  assert.match(notes[0]!.properties.hs_note_body!, /Ref: lc-[0-9a-f]{12}/);
});
// @relation(REQ-F-060, REQ-F-062, scope=range_end)

// @relation(REQ-F-063, scope=range_start)
test("lifecyclestage (policy never) is not touched on an existing contact; empty fields are filled", async () => {
  const { sim, connector, mapping } = setup();
  const l = lead(2);
  await connector.create("contacts", {
    email: l.contact.email!,
    lastname: l.contact.lastName!,
    lifecyclestage: "customer",
    jobtitle: "CEO",
  });
  const r = await syncLead({ connector, journal: new MemoryJournal(), mapping }, { key: l.id, lead: l });
  assert.equal(r.status === "synced" && r.person.action, "updated");
  const c = sim.list("contacts")[0]!;
  assert.equal(c.properties.lifecyclestage, "customer");
  assert.equal(c.properties.jobtitle, "CEO");
  assert.equal(c.properties.firstname, l.contact.firstName);
  assert.equal(sim.list("contacts").length, 1);
});
// @relation(REQ-F-063, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("search index lag: a retry after a lost create still finds the contact (consistent read by idProperty)", async () => {
  const { sim, connector, mapping } = setup();
  sim.indexLagMs = 60_000;
  let lose = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/contacts" && lose ? ((lose = false), "lost") : undefined);
  const journal = new MemoryJournal();
  const l = lead(3);
  await assert.rejects(
    syncLead({ connector, journal, mapping }, { key: l.id, lead: l }),
    (e: unknown) => e instanceof ConnectorError && e.ambiguous,
  );
  const r = await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
  assert.equal(r.status === "synced" && r.person.action, "updated");
  assert.equal(sim.list("contacts").length, 1);
  assert.equal(sim.list("companies").length, 1);
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("without the external-id property, a lost create is recovered through the unique e-mail", async () => {
  const { sim, connector } = setup({ externalIdProperty: false });
  const mapping = MappingDoc.parse({
    ...HUBSPOT_TEMPLATE,
    objects: HUBSPOT_TEMPLATE.objects.map((o) => ({ ...o, externalIdField: undefined })),
  });
  sim.indexLagMs = 60_000;
  let lose = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/contacts" && lose ? ((lose = false), "lost") : undefined);
  const journal = new MemoryJournal();
  const l = lead(4);
  await assert.rejects(syncLead({ connector, journal, mapping }, { key: l.id, lead: l }));
  await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
  assert.equal(sim.list("contacts").length, 1);
});
// @relation(REQ-F-062, scope=range_end)

test("rate-limit headers: Remaining 0 pauses the limiter for the interval", async () => {
  const sim = new HubSpotSimulator();
  let now = 1_000_000;
  const limiter = new MemoryRateLimiter(HUBSPOT_LIMITS, { now: () => now, sleep: async (ms) => void (now += ms) });
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("t")),
    fetch: sim.fetch,
    limiter,
    clock: { now: () => now, sleep: async (ms) => void (now += ms) },
  });
  sim.tenSecondLimit = 2;
  await connector.get("contacts", "1", ["email"]);
  await connector.get("contacts", "2", ["email"]); // response says Remaining: 0
  // the pause (10 s) is longer than the inline wait limit (5 s): the call is refused for a later retry
  await assert.rejects(
    connector.get("contacts", "3", ["email"]),
    (e: unknown) => e instanceof ConnectorError && e.rateLimited && (e.retryAfterMs ?? 0) >= 9_000,
  );
  now += 10_000;
  sim.tenSecondLimit = 0; // the simulator's window (wall clock) has passed too
  assert.equal(await connector.get("contacts", "3", ["email"]), null, "after the interval calls go through again");
});

test("a 429 with SECONDLY policy is retried inline after a short wait", async () => {
  const { sim, connector } = setup();
  sim.failNext(429, { retryAfterSec: 1 });
  assert.equal(await connector.get("contacts", "404", ["email"]), null);
});

test("batch create results are correlated by external id, not by position", async () => {
  const { sim, connector, mapping } = setup();
  const leads = [lead(10), lead(11), lead(12)];
  const out = await syncMany(
    { connector, journal: new MemoryJournal(), mapping },
    leads.map((l) => ({ key: l.id, lead: l })),
  );
  for (const [i, r] of out.entries()) {
    assert.ok("outcome" in r && r.outcome.status === "synced", JSON.stringify(r));
    if ("outcome" in r && r.outcome.status === "synced") {
      const id = r.outcome.person.ref.id;
      const c = sim.list("contacts").find((x) => x.id === id)!;
      assert.equal(c.properties.email, leads[i]!.contact.email!.toLowerCase());
    }
  }
  assert.equal(sim.list("contacts").length, 3);
  assert.equal(
    sim.log.filter((x) => x.path === "/crm/v3/objects/contacts/batch/create").length,
    1,
    "one batch create call",
  );
  assert.equal(
    sim.log.filter((x) => x.path === "/crm/v3/objects/contacts/batch/read").length,
    1,
    "one batch e-mail lookup",
  );
});
