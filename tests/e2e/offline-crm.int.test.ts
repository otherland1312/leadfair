// @relation(REQ-F-021, REQ-F-035, REQ-F-037, REQ-F-061, REQ-F-063, REQ-F-071, REQ-NF-067, scope=file)
// Sync, extraction and CRM push in one flow: an offline card lead (sync, HLC clocks) is extracted by the
// SPEC-08 pipeline (scripted LLM), resolved against the CRM (entity resolution, simulated
// HubSpot portal) and pushed exactly once; flagged cards are held, approved and pushed once, and a
// later device edit is pushed again to the same CRM record (through the push step journal).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { CardPipeline } from "@leadfair/extraction";
import type { LLMClient, LLMRequest, LLMResponse } from "@leadfair/llm-gateway";
import type { HubSpotSimulator } from "@leadfair/connector-hubspot/simulator";
import { modelCardJson, type CardSpec } from "../../packages/extraction/src/testing.ts";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const good: CardSpec = {
  fields: {
    given_name: "Jonas",
    family_name: "Brückner",
    company: "Weser Antriebe GmbH",
    job_title: "Vertriebsleiter",
  },
  emails: ["j.brueckner@weser-antriebe.example"],
  phones: [{ value: "+49 511 7654321" }],
};

class LLM implements LLMClient {
  script: (req: LLMRequest) => string = () => modelCardJson(good);
  calls = 0;
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.calls++;
    return {
      text: this.script(req),
      stopReason: "end_turn",
      model: req.model,
      route: "bedrock-eu-central-1",
      region: "eu",
      usage: { inputTokens: 300, outputTokens: 250, cachedTokens: 0 },
      latencyMs: 1,
      replayed: false,
      requestHash: "x",
    };
  }
}
const llm = new LLM();

let h: Harness;
before(async () => {
  h = await harness({
    extractor: new CardPipeline(llm),
    app: { extractRate: { perPrincipalPerMin: 1000, perTenantPerMin: 1000 }, backfillCap: 1000 },
  });
});
after(() => h?.stop());

async function seedContact(sim: HubSpotSimulator, properties: Record<string, string>) {
  const t = sim.registerToken(`seed-${randomUUID()}`);
  const r = await sim.fetch("https://api.hubapi.com/crm/v3/objects/contacts", {
    method: "POST",
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
    body: JSON.stringify({ properties }),
  });
  const id = String(((await r.json()) as { id: string }).id);
  await new Promise((res) => setTimeout(res, sim.indexLagMs + 100)); // HubSpot search is eventually consistent
  return id;
}
const row = async (w: { tenantId: string }, id: string) =>
  (
    await h.db.read(w.tenantId, (q) =>
      q.query(
        "select l.status, l.contact, l.extraction_attempts, l.review_reasons, s.status as crm, s.crm_id from lead l left join lead_sync s on s.tenant_id = l.tenant_id and s.lead_id = l.id and s.target = 'crm' where l.id = $1",
        [id],
      ),
    )
  ).rows[0];
const count = async (w: { tenantId: string }, sql: string, id: string) =>
  (await h.db.read(w.tenantId, (q) => q.query(sql, [id]))).rows[0].n as number;
const synced = (w: { tenantId: string }, id: string) =>
  count(w, "select count(*)::int as n from audit_log where entity_id = $1 and action = 'lead.synced'", id);
const settle = () => new Promise((r) => setTimeout(r, 1500));

function cardLead(d: TestDevice, eventId: string) {
  const m = d.create(eventId, { source: "card", answers: { interest: ["Drives"], followup: "Call" }, completed: true });
  m.patches.push({ path: "cardImage", value: PNG, hlc: d.hlc.now(), base: null });
  return m;
}

describe("offline card lead into the CRM", () => {
  // @relation(REQ-F-061, REQ-F-063, scope=range_start)
  test("an offline card is extracted once, linked to the existing CRM contact (complement-only) and pushed once; a later edit re-pushes to it", async () => {
    llm.script = () => modelCardJson(good);
    const w = await h.workspace("TriLink");
    const { sim } = await h.connectHubSpot(w, { externalIdProperty: true });
    const existing = await seedContact(sim, {
      firstname: "Jonas",
      lastname: "Brückner",
      email: "j.brueckner@weser-antriebe.example",
      company: "Weser Antriebe GmbH",
      jobtitle: "Head of Sales",
    });

    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await h.until(async () => (await row(w, m.id))?.crm === "synced", 30_000);
    await settle();

    let r = await row(w, m.id);
    assert.equal(r.extraction_attempts, 1, "one extraction");
    assert.equal(await count(w, "select count(*)::int as n from extraction_run where lead_id = $1", m.id), 1);
    assert.equal(r.crm_id, existing, "linked to the existing CRM contact, not a new one");
    assert.equal(sim.list("contacts").length, 1, "no duplicate contact");
    const c = sim.list("contacts")[0]!;
    assert.equal(c.properties.jobtitle, "Head of Sales", "existing CRM value is not overwritten");
    assert.equal(c.properties.phone, "+495117654321", "empty CRM field complemented from the card");
    assert.equal(await synced(w, m.id), 1, "pushed once");
    assert.equal(sim.notesOf(existing).length, 1, "one activity");
    const dec = await h.db.read(w.tenantId, (q) =>
      q.query(
        "select decision, decided_by from match_decision where lead_id = $1 and role = 'person' and source = 'crm'",
        [m.id],
      ),
    );
    assert.deepEqual(
      dec.rows.map((x) => [x.decision, x.decided_by]),
      [["link", "auto"]],
    );

    // the booth adds the visitor's mobile and "corrects" the job title after the push
    assert.equal(
      (
        await d.send(h, w.deviceKey, [
          d.edit(m.id, { "contact.mobile": "+49 170 1234567", "contact.jobTitle": "Sales Director" }),
        ])
      ).status,
      200,
    );
    await h.until(() => sim.list("contacts")[0]!.properties.mobilephone === "+491701234567", 30_000);
    await h.until(async () => (await row(w, m.id))?.crm === "synced", 30_000);
    r = await row(w, m.id);
    assert.equal(r.crm_id, existing, "same CRM record");
    assert.equal(sim.list("contacts").length, 1, "still no duplicate");
    assert.equal(
      sim.list("contacts")[0]!.properties.jobtitle,
      "Head of Sales",
      "a matched CRM record is only complemented",
    );
    assert.equal(llm.calls <= 2, true, `no second extraction (${llm.calls} model calls)`);
  });
  // @relation(REQ-F-061, REQ-F-063, scope=range_end)

  // @relation(REQ-NF-067, REQ-F-071, scope=range_start)
  test("a flagged offline card is held, approved, pushed once; a later device edit updates the same CRM record", async () => {
    llm.calls = 0;
    llm.script = () => modelCardJson({ ...good, suspicious: true });
    const w = await h.workspace("TriHold");
    const { sim } = await h.connectHubSpot(w, { externalIdProperty: true });
    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await h.until(async () => (await row(w, m.id))?.status === "needs_review", 30_000);
    await settle();
    let r = await row(w, m.id);
    assert.ok(r.review_reasons.includes("injection_suspected"));
    assert.equal(r.crm, "pending", "one state at a time: the CRM side waits, no dedupe review yet");
    assert.equal(sim.list("contacts").length, 0, "no CRM write while held");
    assert.equal((await h.call("GET", "/api/review-items?type=dedupe_crm", { token: w.ownerToken })).json.length, 0);

    const ap = await h.call("POST", `/api/leads/${m.id}/review`, {
      token: w.ownerToken,
      body: { action: "approve", contact: { ...r.contact, email: "jonas.b@weser-antriebe.example" } },
    });
    assert.equal(ap.status, 200, ap.text);
    await h.until(async () => (await row(w, m.id))?.crm === "synced", 30_000);
    await settle();
    r = await row(w, m.id);
    assert.equal(r.status, "synced");
    assert.equal(sim.list("contacts").length, 1, "created once");
    const id = r.crm_id as string;
    assert.equal(
      sim.list("contacts")[0]!.properties.email,
      "jonas.b@weser-antriebe.example",
      "the reviewer's correction reached the CRM",
    );
    assert.equal(await synced(w, m.id), 1, "pushed once");

    // a device edit after the push: pushed again to the record the push created (edited fields win there)
    assert.equal((await d.send(h, w.deviceKey, [d.edit(m.id, { "contact.jobTitle": "Head of Sales" })])).status, 200);
    await h.until(() => sim.list("contacts")[0]!.properties.jobtitle === "Head of Sales", 30_000);
    await h.until(async () => (await row(w, m.id))?.crm === "synced", 30_000);
    r = await row(w, m.id);
    assert.equal(r.status, "synced", "not held again after the release");
    assert.equal(r.crm_id, id, "same CRM record");
    assert.equal(sim.list("contacts").length, 1, "no duplicate");
    assert.equal(await synced(w, m.id), 2, "one push per version");
  });
  // @relation(REQ-NF-067, REQ-F-071, scope=range_end)
});
