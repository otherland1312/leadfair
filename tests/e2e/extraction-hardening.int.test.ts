// Extraction API hardening (security and correctness): review hold before the CRM,
// bounded backfill, authoritative re-run, OCR/locale in the backfill, rate limit, backfill cap,
// budget stop, body and image limits, generic errors, lead scoping, erasure. Scripted LLM.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { CardPipeline } from "@leadfair/extraction";
import { LLMError, type LLMClient, type LLMRequest, type LLMResponse } from "@leadfair/llm-gateway";
import { modelCardJson, type CardSpec } from "../../packages/extraction/src/testing.ts";
import { PgBudgetGuard } from "../../apps/api/src/runtime.ts";
import { harness, type Harness } from "../helpers/harness.ts";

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

type Script = (req: LLMRequest) => Promise<string> | string;
class LLM implements LLMClient {
  script: Script = () => modelCardJson(good);
  seen: LLMRequest[] = [];
  async complete(req: LLMRequest): Promise<LLMResponse> {
    this.seen.push(req);
    const text = await this.script(req);
    return {
      text,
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
after(() => h.stop());
const reset = (s: Script = () => modelCardJson(good)) => {
  llm.script = s;
  llm.seen = [];
};
const put = (w: { deviceKey: string }, lead: Record<string, unknown>) =>
  h.call("PUT", `/api/leads/${lead.id}`, { token: w.deviceKey, body: lead });
const status = async (w: { tenantId: string }, id: string) =>
  (
    await h.db.read(w.tenantId, (q) =>
      q.query("select status, review_reasons, extraction_attempts from lead where id = $1", [id]),
    )
  ).rows[0];
const settle = () => new Promise((r) => setTimeout(r, 1200));

// @relation(REQ-NF-067, TST-084, REQ-F-071, scope=range_start)
test("an injection-flagged backfill result is held, not pushed; a reviewer releases it", async () => {
  reset(() => modelCardJson({ ...good, suspicious: true }));
  const w = await h.workspace("Hold");
  const lead = h.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG });
  assert.equal((await put(w, lead)).status, 200);
  await h.until(async () => (await status(w, lead.id))?.status === "needs_review");
  await settle();
  assert.equal(h.fakeCrm(w.tenantId).contacts.size, 0, "no CRM write while held");
  assert.ok((await status(w, lead.id)).review_reasons.includes("injection_suspected"));
  const r = await h.call("POST", `/api/leads/${lead.id}/review`, {
    token: w.ownerToken,
    body: {
      action: "approve",
      contact: {
        firstName: "Jonas",
        lastName: "Brückner",
        email: "j.brueckner@weser-antriebe.example",
        company: "Weser Antriebe GmbH",
      },
    },
  });
  assert.equal(r.status, 200, r.text);
  await h.until(() => h.fakeCrm(w.tenantId).contacts.size === 1);
});
// @relation(REQ-NF-067, TST-084, REQ-F-071, scope=range_end)

// @relation(REQ-NF-067, TST-084, scope=range_start)
test("sync path: a lead linked to an injection-flagged /api/extract run is held on PUT", async () => {
  reset(() => modelCardJson({ ...good, suspicious: true }));
  const w = await h.workspace("HoldSync");
  const leadId = crypto.randomUUID();
  const ex = await h.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG, leadId } });
  assert.equal(ex.status, 200, ex.text);
  assert.equal(ex.json.flags.injectionSuspected, true);
  assert.equal((await put(w, h.lead(w.eventId, { id: leadId, source: "card", contact: ex.json.fields }))).status, 200);
  assert.equal((await status(w, leadId)).status, "needs_review");
  await settle();
  assert.equal(h.fakeCrm(w.tenantId).contacts.size, 0);
});
// @relation(REQ-NF-067, TST-084, scope=range_end)

test("an unreadable card is extracted exactly once and ends in needs_review (no backfill loop)", async () => {
  reset(() => modelCardJson({ legible: false }));
  const w = await h.workspace("Unreadable");
  const lead = h.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG });
  await put(w, lead);
  await h.until(async () => (await status(w, lead.id))?.status === "needs_review");
  await settle();
  const runs = await h.db.read(w.tenantId, (q) =>
    q.query("select count(*)::int as n from extraction_run where lead_id = $1", [lead.id]),
  );
  assert.equal(runs.rows[0].n, 1, "one extraction run");
  assert.ok(llm.seen.length <= 2, `at most fast + slow (${llm.seen.length})`);
  const st = await status(w, lead.id);
  assert.equal(st.extraction_attempts, 1);
  assert.ok(st.review_reasons.includes("not_legible"));
  assert.equal(h.fakeCrm(w.tenantId).contacts.size, 0);
});

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("sync slow-path timeout: the lead is re-extracted authoritatively; user edits win", async () => {
  // Fast result lacks the company (escalates); the slow path hangs in the sync call, answers in the backfill.
  let sync = true;
  reset((req) => {
    if (req.model === "claude-haiku-5-5")
      return modelCardJson({ ...good, fields: { ...good.fields, company: undefined, job_title: "Vertriebsleitr" } });
    return sync
      ? new Promise<string>(() => {})
      : modelCardJson({ ...good, fields: { ...good.fields, job_title: "Vertriebsleiter" } });
  });
  const w = await h.workspace("Rerun");
  const leadId = crypto.randomUUID();
  const appSync = await h.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG, leadId } });
  assert.equal(appSync.json.authoritative, false);
  assert.equal(appSync.json.keepImage, true);
  sync = false;
  const contact = { ...appSync.json.fields, firstName: "Jonas-Peter" }; // the user corrected the first name
  await put(w, h.lead(w.eventId, { id: leadId, source: "card", contact, cardImage: PNG }));
  const crm = h.fakeCrm(w.tenantId);
  await h.until(() => crm.contacts.size === 1);
  const c = [...crm.contacts.values()][0]!;
  assert.equal(c.company, "Weser Antriebe GmbH", "authoritative value filled in");
  assert.equal(c.firstName, "Jonas-Peter", "user edit kept");
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

test("the backfill passes device OCR text and locale (national number resolved)", async () => {
  reset(() => modelCardJson({ ...good, phones: [{ value: "0511 7654321", type: "landline" }] }));
  const w = await h.workspace("Ocr");
  const lead = h.lead(w.eventId, {
    source: "card",
    contact: {},
    cardImage: PNG,
    ocrText: "Jonas Brückner\nVertriebsleiter\nWeser Antriebe GmbH\nj.brueckner@weser-antriebe.example\n0511 7654321",
    locale: "de-DE",
  });
  await put(w, lead);
  const crm = h.fakeCrm(w.tenantId);
  await h.until(() => crm.contacts.size === 1);
  assert.ok(
    llm.seen.some((r) =>
      r.user.some((u) => u.type === "text" && u.text.includes("<card_text>") && u.text.includes("de-DE")),
    ),
  );
  assert.equal([...crm.contacts.values()][0]!.phone, "+495117654321");
});

test("/api/extract is rate-limited per principal; image-only backfills are capped per tenant", async () => {
  reset();
  const h2 = await harness({
    extractor: new CardPipeline(llm),
    worker: false,
    app: { extractRate: { perPrincipalPerMin: 2, perTenantPerMin: 100 }, backfillCap: 1 },
  });
  try {
    const w = await h2.workspace("Rate");
    for (let i = 0; i < 2; i++)
      assert.equal((await h2.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG } })).status, 200);
    const r = await h2.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG } });
    assert.equal(r.status, 429);
    assert.ok(Number(r.headers.get("retry-after")) > 0);
    assert.equal(
      (
        await h2.call("PUT", `/api/leads/${crypto.randomUUID()}`, {
          token: w.deviceKey,
          body: h2.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG }),
        })
      ).status,
      200,
    );
    const lead2 = h2.lead(w.eventId, { source: "card", contact: {}, cardImage: PNG });
    assert.equal(
      (await h2.call("PUT", `/api/leads/${lead2.id}`, { token: w.deviceKey, body: lead2 })).status,
      429,
      "second waiting card over the cap",
    );
  } finally {
    await h2.stop();
  }
});

// @relation(REQ-NF-031, scope=range_start)
test("the per-tenant budget guard stops model calls at the monthly limit", async () => {
  const w = await h.workspace("Budget");
  await h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q("update tenant set llm_budget_usd_month = 0.01 where id = $1", [w.tenantId]),
  );
  const guard = new PgBudgetGuard(h.db, 0);
  await guard.check(w.tenantId);
  await h.db.command({ tenantId: w.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into llm_call (tenant_id, task, model, route, region, prompt_version, req_hash, cost_usd) values ($1, 'card.extract.slow', 'm', 'r', 'eu', 'v', 'h', 0.02)",
      [w.tenantId],
    ),
  );
  await assert.rejects(guard.check(w.tenantId), (e: unknown) => e instanceof LLMError && e.kind === "budget");
});
// @relation(REQ-NF-031, scope=range_end)

test("body and image limits: oversized bodies 413, mislabelled images 400", async () => {
  const w = await h.workspace("Limits");
  const big = await h.call("POST", "/api/extract", {
    token: w.deviceKey,
    body: { image: "data:image/png;base64," + "A".repeat(9 * 1024 * 1024) },
  });
  assert.equal(big.status, 413);
  const other = await h.call("POST", "/api/members", {
    token: w.ownerToken,
    body: { email: "x@y.test", role: "viewer", pad: "x".repeat(1.5 * 1024 * 1024) },
  });
  assert.equal(other.status, 413, "1 MB default elsewhere");
  const jpegAsPng = await h.call("POST", "/api/extract", {
    token: w.deviceKey,
    body: { image: "data:image/png;base64,/9j/4AAQSkZJRgABAQ==" },
  });
  assert.equal(jpegAsPng.status, 400);
  const badLead = h.lead(w.eventId, { source: "card", contact: {}, cardImage: "data:image/jpeg;base64,iVBORw0KGgo=" });
  assert.equal((await put(w, badLead)).status, 400);
});

test("a failed extraction answers a generic 502 without provider text", async () => {
  reset(() =>
    Promise.reject(new LLMError("config", "provider error 404 not_found_error: model for erika@x.example", 404)),
  );
  const w = await h.workspace("Err");
  const r = await h.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG } });
  assert.equal(r.status, 502);
  assert.deepEqual(Object.keys(r.json).sort(), ["error", "requestId"]);
  assert.ok(!r.text.includes("erika"));
});

test("a run cannot be attached to a lead outside the caller's event scope", async () => {
  reset();
  const w = await h.workspace("Scope");
  const ev2 = await h.call("POST", "/api/events", {
    token: w.ownerToken,
    body: { slug: "other", name: "Other", questionnaire: { id: "q", title: "t", questions: [] } },
  });
  const lead = h.lead(ev2.json.id, { contact: { lastName: "X", email: "x@y.example" } });
  assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: w.ownerToken, body: lead })).status, 200);
  const key = await h.call("POST", "/api/api-keys", {
    token: w.ownerToken,
    body: { name: "scoped", scopes: ["extract.run", "lead.capture"], eventScopes: [w.eventId] },
  });
  const r = await h.call("POST", "/api/extract", { token: key.json.key, body: { image: PNG, leadId: lead.id } });
  assert.equal(r.status, 404);
});

test("extraction runs are erasable with the lead; input hashes are keyed per tenant", async () => {
  reset();
  const a = await h.workspace("EraseA");
  const b = await h.workspace("EraseB");
  const id = crypto.randomUUID();
  await h.call("POST", "/api/extract", {
    token: a.deviceKey,
    body: { ocrText: "Jonas Brückner\nWeser Antriebe GmbH\nj.brueckner@weser-antriebe.example", leadId: id },
  });
  await h.call("POST", "/api/extract", {
    token: b.deviceKey,
    body: { ocrText: "Jonas Brückner\nWeser Antriebe GmbH\nj.brueckner@weser-antriebe.example" },
  });
  const ha = (await h.db.read(a.tenantId, (q) => q.query("select input_hash from extraction_run"))).rows[0].input_hash;
  const hb = (await h.db.read(b.tenantId, (q) => q.query("select input_hash from extraction_run"))).rows[0].input_hash;
  assert.notEqual(ha, hb, "same card, different tenants: different hashes");
  const { eraseExtractionRuns } = await import("../../apps/api/src/repo.ts");
  await h.db.command({ tenantId: a.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    eraseExtractionRuns(tx, id),
  );
  assert.equal(
    (
      await h.db.read(a.tenantId, (q) =>
        q.query("select count(*)::int as n from extraction_run where lead_id = $1", [id]),
      )
    ).rows[0].n,
    0,
  );
});
