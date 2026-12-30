// @relation(TST-031, REQ-F-062, scope=file)
// Idempotency chaos against the Salesforce simulator, in both modes and with and
// without the external-id field: 503s, connection resets, 429s and Composite / create responses lost
// after the write was applied. Each lead is retried until it syncs. Expect 0 duplicate records.
// CHAOS_RUNS (default 2000 per variant; the test case asks for 10,000) sets the number of leads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc, type MappingDocInput } from "@leadfair/domain";
import { ConnectorError, MemoryJournal, StaticToken, syncLead } from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import { SALESFORCE_CONTACT_TEMPLATE, SALESFORCE_LEAD_TEMPLATE, SF_EXTERNAL_ID, SalesforceConnector } from "./index.ts";
import { SalesforceSimulator } from "./simulator.ts";

const RUNS = Number(process.env.CHAOS_RUNS ?? 2000);
const prng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 2 ** 32);

const variants: [string, MappingDocInput, boolean][] = [
  ["Lead mode, external id", SALESFORCE_LEAD_TEMPLATE, true],
  ["Contact + Account, no external id field", SALESFORCE_CONTACT_TEMPLATE, false],
];

for (const [name, template, ext] of variants) {
  // @relation(TST-031, REQ-F-062, scope=range_start)
  test(`Salesforce ${name}: ${RUNS} leads, 3 forced failures each plus random faults -> 0 duplicates`, async (t) => {
    const sim = new SalesforceSimulator(ext ? { externalIdField: SF_EXTERNAL_ID } : {});
    const rnd = prng(7);
    const forced = new Map<string, number>();
    let current = "";
    const stats = { error503: 0, error429: 0, reset: 0, lost: 0 };
    sim.chaos = (op) => {
      const left = forced.get(current) ?? 0;
      const isWrite = (op.startsWith("POST ") || op.startsWith("PATCH ")) && !op.includes("/query");
      let a: "error503" | "error429" | "reset" | "lost" | undefined;
      if (left > 0 && (isWrite || rnd() < 0.3)) {
        forced.set(current, left - 1);
        a = isWrite ? (rnd() < 0.6 ? "lost" : "reset") : rnd() < 0.5 ? "error503" : "error429";
      } else if (rnd() < 0.05) a = (["error503", "reset", "lost", "error429"] as const)[Math.floor(rnd() * 4)];
      if (a) stats[a]++;
      return a;
    };
    const connector = new SalesforceConnector({
      tokens: new StaticToken(sim.registerToken("sess")),
      instanceUrl: sim.instanceUrl,
      fetch: sim.fetch,
      clock: { now: () => Date.now(), sleep: async () => {} },
    });
    const doc = MappingDoc.parse(template);
    const mapping = ext
      ? doc
      : MappingDoc.parse({ ...doc, objects: doc.objects.map((o) => ({ ...o, externalIdField: undefined })) });
    const journal = new MemoryJournal();
    let attempts = 0;
    for (let i = 0; i < RUNS; i++) {
      const l = canonicalLead("d00dfeed", "2026-11-27T10:00:00.000Z", i);
      current = l.id;
      forced.set(l.id, 3);
      let ok = false;
      for (let attempt = 0; attempt < 25 && !ok; attempt++) {
        attempts++;
        try {
          const r = await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
          assert.equal(r.status, "synced", JSON.stringify(r));
          ok = true;
        } catch (e) {
          if (!(e instanceof ConnectorError) || !e.retryable) throw e;
        }
      }
      assert.ok(ok, `lead ${i} did not sync`);
    }
    const person = mapping.objects.find((o) => o.role === "person")!.object;
    const people = sim.list(person);
    assert.equal(people.length, RUNS, `exactly one ${person} per lead`);
    assert.equal(new Set(people.map((p) => String(p.Email).toLowerCase())).size, RUNS);
    if (mapping.mode === "contact_account") {
      // leads share companies: one Account per distinct company (dedupe on push), never one per retry
      const companies = new Set(
        Array.from(
          { length: RUNS },
          (_, i) => canonicalLead("d00dfeed", "2026-11-27T10:00:00.000Z", i).contact.company,
        ),
      );
      assert.equal(sim.list("Account").length, companies.size, "exactly one Account per company");
      for (const c of people) assert.ok(c.AccountId, "every Contact is linked to its Account");
    }
    const tasks = sim.list("Task");
    assert.equal(tasks.length, RUNS, "exactly one Task per lead");
    assert.equal(new Set(tasks.map((t) => t.WhoId)).size, RUNS);
    assert.ok(stats.lost > RUNS / 2, JSON.stringify(stats));
    t.diagnostic(JSON.stringify({ variant: name, runs: RUNS, attempts, faults: stats, requests: sim.log.length }));
  });
  // @relation(TST-031, REQ-F-062, scope=range_end)
}
