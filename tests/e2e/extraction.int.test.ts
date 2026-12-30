// @relation(REQ-NF-060, REQ-NF-004, scope=file)
// Extraction through the API: POST /api/extract (sync fast path, 202 queued), the backfill job,
// extraction_run provenance and stage timings. Real Postgres + RLS +
// graphile-worker; the LLM is scripted (no network).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { CardPipeline } from "@leadfair/extraction";
import { modelCardJson } from "../../packages/extraction/src/testing.ts";
import { LLMError, type LLMClient, type LLMRequest, type LLMResponse } from "@leadfair/llm-gateway";
import { harness, type Harness } from "../helpers/harness.ts";

const PNG = "data:image/png;base64,iVBORw0KGgo=";
const card = modelCardJson({
  fields: {
    given_name: "Jonas",
    family_name: "Brückner",
    company: "Weser Antriebstechnik Gmbh",
    job_title: "Vertriebsleiter",
    city: "Hannover",
    postal_code: "30159",
  },
  emails: ["j.brueckner@weser-antrieb.example"],
  phones: [{ value: "0511 7654321", type: "landline" }],
});

class ScriptedLLM implements LLMClient {
  mode: "ok" | "rate_limit" = "ok";
  calls = 0;
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.calls++;
    if (this.mode === "rate_limit") throw new LLMError("rate_limit", "429 (scripted)", 429);
    return {
      text: card,
      stopReason: "end_turn",
      model: req.model,
      route: "bedrock-eu-central-1",
      region: "eu",
      usage: { inputTokens: 300, outputTokens: 250, cachedTokens: 1200 },
      latencyMs: 5,
      replayed: false,
      requestHash: "x",
    };
  }
}

let h: Harness;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
const llm = new ScriptedLLM();
before(async () => {
  h = await harness({ extractor: new CardPipeline(llm) });
  ws = await h.workspace("Extract");
});
after(() => h.stop());

// @relation(REQ-F-021, TST-013, REQ-NF-060, TST-077, scope=range_start)
test("POST /api/extract: fields with confidence and provenance, Server-Timing, extraction_run without values", async () => {
  llm.mode = "ok";
  const leadId = crypto.randomUUID();
  const r = await h.call("POST", "/api/extract", {
    token: ws.deviceKey,
    body: { image: PNG, locale: "de-DE", leadId },
  });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.status, "done");
  assert.equal(r.json.fields.phone, "+495117654321", "E.164 with the country from the locale");
  assert.equal(r.json.fields.company, "Weser Antriebstechnik GmbH");
  for (const [k, d] of Object.entries<any>(r.json.detail)) {
    assert.ok(d.confidence >= 0 && d.confidence <= 1, k);
    for (const f of ["model", "route", "region", "promptVersion"]) assert.ok(d.provenance[f], `${k}.${f}`);
  }
  assert.match(r.headers.get("server-timing") ?? "", /fast;dur=\d+.*extract;dur=\d+.*total;dur=\d+/);
  // The lead arrives later with the extracted contact; the run is linked by the client lead id.
  const lead = h.lead(ws.eventId, { id: leadId, source: "card", contact: r.json.fields });
  assert.equal((await h.call("PUT", `/api/leads/${leadId}`, { token: ws.deviceKey, body: lead })).status, 200);
  const runs = await h.call("GET", `/api/leads/${leadId}/extraction`, { token: ws.deviceKey });
  assert.equal(runs.status, 200);
  assert.equal(runs.json.length, 1);
  const run = runs.json[0];
  assert.equal(run.trigger, "api");
  assert.equal(run.region, "eu");
  assert.equal(run.fields.lastName.model, "claude-haiku-5-5");
  assert.equal(run.fields.lastName.promptVersion, "card-extract-v2");
  assert.ok(typeof run.fields.lastName.confidence === "number");
  assert.ok(run.costUsd > 0);
  assert.ok(!JSON.stringify(run).includes("Brückner"), "no field values in extraction_run (data minimisation)");
});
// @relation(REQ-F-021, TST-013, REQ-NF-060, TST-077, scope=range_end)

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("POST /api/extract answers 202 queued when the provider rate-limits the fast path", async () => {
  llm.mode = "rate_limit";
  const t0 = Date.now();
  const r = await h.call("POST", "/api/extract", { token: ws.deviceKey, body: { image: PNG } });
  assert.equal(r.status, 202, r.text);
  assert.deepEqual(r.json, { status: "queued", reason: "rate_limit" });
  assert.ok(Date.now() - t0 < 2500, "queued answer comes back inside the fast-path budget");
  assert.match(r.headers.get("server-timing") ?? "", /total;dur=\d+/);
  llm.mode = "ok";
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

test("POST /api/extract validates its input", async () => {
  assert.equal((await h.call("POST", "/api/extract", { token: ws.deviceKey, body: {} })).status, 400);
  assert.equal(
    (await h.call("POST", "/api/extract", { token: ws.deviceKey, body: { image: "not a data url" } })).status,
    400,
  );
  const textOnly = await h.call("POST", "/api/extract", {
    token: ws.deviceKey,
    body: { ocrText: "Jonas Brückner\nWeser Antriebstechnik Gmbh\nj.brueckner@weser-antrieb.example" },
  });
  assert.equal(textOnly.status, 200, "device OCR text alone is accepted");
});

// @relation(REQ-F-035, REQ-NF-004, TST-052, scope=range_start)
test("backfill job: queued card is extracted with timings, provenance run and E.164, then pushed", async () => {
  llm.mode = "ok";
  const w = await h.workspace("Backfill");
  // The device locale resolves the national phone number; without it the lead would be held.
  const lead = h.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG, locale: "de-DE" });
  assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: w.deviceKey, body: lead })).status, 200);
  const crm = h.fakeCrm(w.tenantId);
  await h.until(() => crm.contacts.size === 1);
  assert.equal([...crm.contacts.values()][0]!.lastName, "Brückner");
  const runs = (await h.call("GET", `/api/leads/${lead.id}/extraction`, { token: w.deviceKey })).json as any[];
  assert.equal(runs[0].trigger, "backfill");
  assert.ok(Number.isInteger(runs[0].timings.queueMs), "queue latency recorded");
  assert.ok(Number.isInteger(runs[0].timings.totalMs));
  const log = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: w.deviceKey })).json as any[];
  assert.ok(
    log.some((l) =>
      /backfill extraction via claude-haiku-5-5 \(bedrock-eu-central-1\) in \d+ ms, \d+ ms after receipt/.test(l.msg),
    ),
  );
  const calls = await h.db.read(w.tenantId, (q) =>
    q.query("select count(*)::int as n from extraction_run where lead_id = $1", [lead.id]),
  );
  assert.equal(calls.rows[0].n, 1);
});
// @relation(REQ-F-035, REQ-NF-004, TST-052, scope=range_end)
