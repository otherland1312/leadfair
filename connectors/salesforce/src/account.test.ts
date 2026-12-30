// @relation(US-206-AC2, scope=file)
// On the Salesforce simulator: a conversation without a person becomes a Task on the
// matching Account (WhatId, no WhoId), its note entries Notes on the Account; no Lead / Contact, no Account created;
// a lost response is recovered by the Task marker (0 duplicates). Lead mode matches on Accounts too (accountLookup).
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  MemoryJournal,
  StaticToken,
  activityMarker,
  syncAccount,
  type CanonicalLead,
} from "@leadfair/connector-sdk";
import { SALESFORCE_CONTACT_TEMPLATE, SALESFORCE_LEAD_TEMPLATE, SF_EXTERNAL_ID, SalesforceConnector } from "./index.ts";
import { SalesforceSimulator } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
const setup = () => {
  const sim = new SalesforceSimulator({ externalIdField: SF_EXTERNAL_ID });
  return {
    sim,
    connector: new SalesforceConnector({
      tokens: new StaticToken(sim.registerToken("sess")),
      instanceUrl: sim.instanceUrl,
      fetch: sim.fetch,
      clock: noSleep,
    }),
  };
};
const noScan = (company: string): CanonicalLead => ({
  id: "0e0e0e0e-0000-4000-8000-000000000001",
  contact: { company },
  answers: { interest: ["Drives"] },
  questions: [{ id: "interest", label: "Interest", type: "multi", options: ["Drives"] }],
  lead: {
    source: "manual",
    score: 10,
    capturedAt: "2026-11-29T09:00:00.000Z",
    capturedBy: "booth-1",
    completedAt: "2026-11-29T09:01:00.000Z",
  },
  event: { id: "ev", name: "Hannover Messe" },
  answerSummary: "Interest: Drives",
  activityBody: "Interest: Drives",
});
const notes = [
  {
    id: "n1",
    version: 1,
    deleted: false,
    input: {
      body: "brochure please",
      author: "Lisa",
      at: "2026-11-29T09:02:00.000Z",
      marker: activityMarker("note:n1"),
    },
  },
];

for (const [mode, template] of [
  ["contact_account", SALESFORCE_CONTACT_TEMPLATE],
  ["lead", SALESFORCE_LEAD_TEMPLATE],
] as const) {
  // @relation(US-206-AC2, scope=range_start)
  test(`Salesforce ${mode}: Task + Note on the matching Account only; a lost Task response gives no duplicate`, async () => {
    const { sim, connector } = setup();
    const acc = await connector.create("Account", { Name: "Kessler Antriebe GmbH" });
    const mapping = MappingDoc.parse(template);
    const journal = new MemoryJournal();
    let lose = true;
    sim.chaos = (op) => (op === "POST /sobjects/Task" && lose ? ((lose = false), "lost") : undefined);
    const l = noScan("Kessler Antriebe GmbH");
    await assert.rejects(
      syncAccount({ connector, journal, mapping }, { key: l.id, lead: l, notes }),
      (e: unknown) => e instanceof ConnectorError && e.ambiguous,
    );
    await journal.release();
    const out = await syncAccount({ connector, journal, mapping }, { key: l.id, lead: l, notes });
    assert.equal(out.status, "account", JSON.stringify(out));
    const tasks = sim.list("Task");
    assert.equal(tasks.length, 1, "found again by its marker");
    assert.equal(tasks[0]!.WhatId, acc.id);
    assert.equal(tasks[0]!.WhoId ?? null, null, "no person on the Task");
    assert.deepEqual(
      sim.list("Note").map((n) => n.ParentId),
      [acc.id],
    );
    assert.deepEqual([sim.list("Account").length, sim.list("Contact").length, sim.list("Lead").length], [1, 0, 0]);
  });
  // @relation(US-206-AC2, scope=range_end)
}

// @relation(US-206-AC2, scope=range_start)
test("Salesforce: no matching Account -> unmatched (CSV-only), nothing written", async () => {
  const { sim, connector } = setup();
  await connector.create("Account", { Name: "Kessler Antriebe GmbH" });
  const l = noScan("Nordwind Logistik KG");
  const out = await syncAccount(
    { connector, journal: new MemoryJournal(), mapping: MappingDoc.parse(SALESFORCE_CONTACT_TEMPLATE) },
    { key: l.id, lead: l },
  );
  assert.equal(out.status, "unmatched");
  assert.deepEqual([sim.list("Account").length, sim.list("Task").length], [1, 0]);
});
// @relation(US-206-AC2, scope=range_end)
