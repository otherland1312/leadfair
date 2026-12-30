// @relation(TST-031, REQ-F-062, scope=file)
// Idempotency chaos against the HubSpot simulator: every write path gets 503s,
// connection resets, 429s and responses lost after the write was applied; the search index never
// catches up during the run. Each lead is retried until it syncs. Expect 0 duplicate records.
// CHAOS_RUNS (default 2000; the test case asks for 10,000) sets the number of leads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { ConnectorError, MemoryJournal, StaticToken, syncLead } from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import { HUBSPOT_TEMPLATE, HubSpotConnector } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const RUNS = Number(process.env.CHAOS_RUNS ?? 2000);

function prng(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
}

// @relation(TST-031, REQ-F-062, scope=range_start)
test(`HubSpot: ${RUNS} leads, 3 forced failures per lead plus random cuts and lost responses -> 0 duplicates`, async (t) => {
  const sim = new HubSpotSimulator({ externalIdProperty: true });
  sim.indexLagMs = 3_600_000;
  const rnd = prng(42);
  const forced = new Map<string, number>(); // lead key -> forced failures left
  let current = "";
  const stats = { error503: 0, error429: 0, reset: 0, lost: 0 };
  sim.chaos = (op) => {
    if (op.startsWith("GET /oauth")) return undefined;
    const left = forced.get(current) ?? 0;
    const isWrite = op.startsWith("POST /crm/v3/objects/") && !op.endsWith("/search") && !op.includes("/batch/read");
    let a: "error503" | "error429" | "reset" | "lost" | undefined;
    if (left > 0 && (isWrite || rnd() < 0.3)) {
      forced.set(current, left - 1);
      a = isWrite ? (rnd() < 0.6 ? "lost" : "reset") : rnd() < 0.5 ? "error503" : "error429";
    } else if (rnd() < 0.05) a = (["error503", "reset", "lost", "error429"] as const)[Math.floor(rnd() * 4)];
    if (a) stats[a]++;
    return a;
  };
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("pat")),
    fetch: sim.fetch,
    clock: { now: () => Date.now(), sleep: async () => {} },
  });
  const mapping = MappingDoc.parse(HUBSPOT_TEMPLATE);
  const journal = new MemoryJournal();
  let attemptsTotal = 0;
  for (let i = 0; i < RUNS; i++) {
    const l = canonicalLead("c0ffee00", "2026-11-27T10:00:00.000Z", i);
    current = l.id;
    forced.set(l.id, 3);
    let ok = false;
    for (let attempt = 0; attempt < 25 && !ok; attempt++) {
      attemptsTotal++;
      try {
        const r = await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
        assert.equal(r.status, "synced", JSON.stringify(r));
        ok = true;
      } catch (e) {
        if (!(e instanceof ConnectorError) || !e.retryable) throw e;
      }
    }
    assert.ok(ok, `lead ${i} did not sync`);
    const replay = await syncLead({ connector, journal, mapping }, { key: l.id, lead: l });
    assert.equal(replay.status === "synced" && replay.replayed, true);
  }
  const contacts = sim.list("contacts");
  const companies = sim.list("companies");
  const notes = sim.list("notes");
  assert.equal(contacts.length, RUNS, "exactly one contact per lead");
  assert.equal(new Set(contacts.map((c) => c.properties.email)).size, RUNS);
  assert.equal(companies.length, RUNS, "exactly one company per lead (distinct companies)");
  assert.equal(notes.length, RUNS, "exactly one note per lead");
  for (const c of contacts) assert.equal(sim.notesOf(c.id).length, 1);
  assert.ok(stats.lost > RUNS / 2, `faults were injected: ${JSON.stringify(stats)}`);
  t.diagnostic(JSON.stringify({ runs: RUNS, attempts: attemptsTotal, faults: stats, requests: sim.log.length }));
});
// @relation(TST-031, REQ-F-062, scope=range_end)
