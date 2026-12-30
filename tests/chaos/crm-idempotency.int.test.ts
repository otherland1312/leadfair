// @relation(TST-031, REQ-F-062, REQ-F-063, scope=file)
// Idempotency chaos, end to end (API + graphile-worker with 8 workers +
// Postgres journal + HubSpot connector + simulated portal), with the hard conditions on:
//   - NO external-id property (leadfair_id missing: only e-mail and the lagging search index remain)
//   - search index lag 1 s (records are not searchable right after creation)
//   - real CRM latency (20..300 ms per call)
//   - expiring leases: lease 1.5 s, no heartbeat, so pushes outlive their leases
//   - duplicate e-mails: 20 % of the reports are a second report of an earlier person
//   - every first contact/company/note create is applied and then its response is lost; 3 % of all
//     other calls fail with 503, 429 or a reset
//   - 60 contacts exist in the CRM beforehand with non-empty fields that must survive (complement only)
// Expect: every report synced, one contact per person, one company per organization, one note per
// report, and no overwritten field.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { fakeWord } from "@leadfair/connector-sdk/testing";
import { harness, type Harness } from "../helpers/harness.ts";

const N = Number(process.env.CHAOS_LEADS ?? 500);
let h: Harness;
before(async () => {
  h = await harness({
    concurrency: 8,
    poolMax: 20,
    perTenantMax: 20, // one tenant on purpose: the per-tenant fair share is not the subject here
    realClock: true,
    push: { leaseMs: 1_500, heartbeatMs: 3_600_000 },
    hubspotSearchLagMs: 1_500,
    // the subject is idempotency, not HubSpot's quota: limits raised (rate limits: see the latency test)
    crmLimits: {
      hubspot: {
        buckets: { default: { capacity: 1000, refillPerSec: 1000 }, search: { capacity: 1000, refillPerSec: 1000 } },
        maxInlineWaitMs: 5000,
      },
    },
  });
});
after(() => h?.stop());

// @relation(TST-031, REQ-F-062, REQ-F-063, scope=range_start)
test(
  `${N} reports, no external id, search lag, latency, expiring leases, duplicate e-mails: 0 duplicates, 0 overwrites`,
  { timeout: 600_000 },
  async () => {
    const ws = await h.workspace("Chaos");
    const { sim } = await h.connectHubSpot(ws, { externalIdProperty: false });
    sim.indexLagMs = 1_000;
    let seed = 4242;
    const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 2 ** 32);
    sim.latency = () => 20 + Math.floor(rnd() * 280);
    const FIRST = ["Anna", "Bernd", "Carla", "Dieter", "Emil", "Frieda", "Gustav", "Ingo", "Jutta", "Konrad"];
    const LAST = ["Albers", "Brandt", "Claasen", "Dorn", "Engel", "Fuchs", "Grote", "Hesse", "Iwanow", "Jung"];
    const people = Math.ceil(N * 0.8);
    const person = (p: number) => {
      const co = p % 50;
      const k = Math.floor(p / 50) % 10;
      const company = `${fakeWord(co, 3)} ${fakeWord(co, 11)} GmbH`;
      const dom = company.split(" ").slice(0, 2).join("").toLowerCase();
      return {
        firstName: FIRST[k]!,
        lastName: LAST[k]!,
        email: `p${p}@${dom}.chaos.test`,
        company,
        website: `https://${dom}.chaos.test`,
      };
    };
    // contacts that already exist in the CRM, with values a CRM user maintains
    const t = sim.registerToken(`seed-${randomUUID()}`);
    const preexisting = new Map<string, string>();
    for (let p = 0; p < 60; p++) {
      const c = person(p * 3);
      const r = await sim.fetch("https://api.hubapi.com/crm/v3/objects/contacts", {
        method: "POST",
        headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
        body: JSON.stringify({
          properties: {
            email: c.email,
            firstname: c.firstName,
            lastname: c.lastName,
            jobtitle: "Kept By CRM User",
            company: "Kept Company Name",
          },
        }),
      });
      preexisting.set(c.email, String(((await r.json()) as { id: string }).id));
    }
    await new Promise((r) => setTimeout(r, 1_100));
    const lostOnce = new Set<string>();
    const stats = { lost: 0, error503: 0, error429: 0, reset: 0 };
    sim.chaos = (op, req) => {
      const isCreate =
        op === "POST /crm/v3/objects/contacts" ||
        op === "POST /crm/v3/objects/companies" ||
        op === "POST /crm/v3/objects/notes";
      if (isCreate) {
        const pr = req.body?.properties ?? {};
        const who = pr.email ?? pr.name ?? String(pr.hs_note_body ?? "").match(/lc-[0-9a-f]{12}/)?.[0];
        const key = `${op}:${who}`;
        if (who && !lostOnce.has(key)) {
          lostOnce.add(key);
          stats.lost++;
          return "lost";
        }
      }
      if (rnd() < 0.03) {
        const a = (["error503", "error429", "reset"] as const)[Math.floor(rnd() * 3)]!;
        stats[a]++;
        return a;
      }
      return undefined;
    };
    const leads = Array.from({ length: N }, (_, i) =>
      h.lead(ws.eventId, { contact: person(i < people ? i : Math.floor(rnd() * people)) }),
    );
    const t0 = Date.now();
    for (let i = 0; i < leads.length; i += 25) {
      await Promise.all(
        leads
          .slice(i, i + 25)
          .map(async (l) =>
            assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200),
          ),
      );
    }
    await h.until(async () => {
      const r = await h.db.read(ws.tenantId, (q) =>
        q.query("select status, count(*)::int as n from lead_sync group by status"),
      );
      const by = Object.fromEntries(r.rows.map((x) => [x.status, x.n]));
      const terminal = await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select status, reason from lead_sync where (status = 'error' and attempts >= 6) or status = 'review' limit 3",
        ),
      );
      if (terminal.rowCount) throw new Error(`terminal errors or reviews: ${JSON.stringify(terminal.rows)}`);
      return by.synced === N;
    }, 580_000);
    const ms = Date.now() - t0;
    const emails = new Set(leads.map((l) => l.contact.email));
    const contacts = sim.list("contacts");
    const untouchedSeeds = [...preexisting.keys()].filter((e) => !emails.has(e)).length;
    assert.equal(
      contacts.length,
      emails.size + untouchedSeeds,
      "one contact per person (duplicate e-mails and pre-existing contacts linked)",
    );
    assert.equal(new Set(contacts.map((c) => c.properties.email)).size, contacts.length);
    const companies = sim.list("companies");
    assert.equal(companies.length, new Set(leads.map((l) => l.contact.company)).size, "one company per organization");
    assert.equal(sim.list("notes").length, N, "one note per report");
    let kept = 0;
    for (const [email, id] of preexisting) {
      const c = contacts.find((x) => x.id === id)!;
      assert.equal(c.properties.jobtitle, "Kept By CRM User", `overwritten: ${email}`);
      assert.equal(c.properties.company, "Kept Company Name", `overwritten: ${email}`);
      if (emails.has(email)) kept++;
    }
    assert.ok(kept > 0, "some reports hit the pre-existing contacts");
    const att = await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select count(*) filter (where outcome = 'error')::int as errors, count(*) filter (where message like 'waiting (STEP_HELD)%')::int as held, count(*) filter (where message like 'waiting (SEARCH_LAG)%')::int as lag, count(*) filter (where message like '%being pushed%')::int as leases from sync_attempt",
      ),
    );
    console.log(
      JSON.stringify({
        reports: N,
        people: emails.size,
        companies: companies.length,
        preexistingHit: kept,
        ms,
        faults: stats,
        failedAttempts: att.rows[0].errors,
        stepHeldWaits: att.rows[0].held,
        searchLagWaits: att.rows[0].lag,
        leaseWaits: att.rows[0].leases,
        crmRequests: sim.log.length,
      }),
    );
  },
);
// @relation(TST-031, REQ-F-062, REQ-F-063, scope=range_end)
