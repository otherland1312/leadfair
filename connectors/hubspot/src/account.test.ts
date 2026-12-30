// @relation(US-206-AC2, scope=file)
// On the HubSpot simulator: a conversation without a person becomes a note associated
// with the matching company only (no contact association), its note entries too; no contact or company created; a lost
// response is recovered through the company's note associations (0 duplicates).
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
import { HUBSPOT_TEMPLATE, HubSpotConnector } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const noSleep = { now: () => Date.now(), sleep: async () => {} };
const noScan = (company: string): CanonicalLead => ({
  id: "0f0f0f0f-0000-4000-8000-000000000001",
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

// @relation(US-206-AC2, scope=range_start)
test("HubSpot: note on the matching company only; entries too; a lost response gives no duplicate", async () => {
  const sim = new HubSpotSimulator({ externalIdProperty: true });
  sim.indexLagMs = 0; // the account existed long before the fair
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("pat-acc")),
    fetch: sim.fetch,
    clock: noSleep,
  });
  const co = await connector.create("companies", { name: "Kessler Antriebe GmbH" });
  const mapping = MappingDoc.parse(HUBSPOT_TEMPLATE);
  const journal = new MemoryJournal();
  let lose = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/notes" && lose ? ((lose = false), "lost") : undefined);
  const l = noScan("Kessler Antriebe GmbH");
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
  await assert.rejects(
    syncAccount({ connector, journal, mapping }, { key: l.id, lead: l, notes }),
    (e: unknown) => e instanceof ConnectorError && e.ambiguous,
  );
  await journal.release();
  const out = await syncAccount({ connector, journal, mapping }, { key: l.id, lead: l, notes });
  assert.equal(out.status, "account", JSON.stringify(out));
  const onCompany = [...(sim.assoc.get(`companies:${co.id}`) ?? [])].filter((x) => x.startsWith("notes:"));
  assert.equal(onCompany.length, 2, "the activity + one entry note, once each");
  assert.equal(sim.list("notes").length, 2);
  assert.equal(sim.list("contacts").length, 0, "no contact");
  assert.equal(sim.list("companies").length, 1, "no company created");
  for (const n of onCompany)
    assert.ok(![...(sim.assoc.get(n) ?? [])].some((x) => x.startsWith("contacts:")), "no contact association");
});
// @relation(US-206-AC2, scope=range_end)
