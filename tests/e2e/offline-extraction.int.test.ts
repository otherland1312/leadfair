// @relation(REQ-F-021, REQ-F-035, REQ-F-037, REQ-F-071, REQ-NF-067, REQ-NF-001, scope=file)
// Integration of offline capture + sync (HLC field clocks) with extraction (SPEC-08,
// review hold): an offline card-image lead uploaded through POST /api/sync/mutations is extracted
// by the real CardPipeline (scripted LLM) in the backfill job exactly once, device edits made
// while the model runs survive, flagged cards are held in needs_review, and the extraction result
// merges through the field clocks without clobbering later device edits.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { CardPipeline } from "@leadfair/extraction";
import type { LLMClient, LLMRequest, LLMResponse } from "@leadfair/llm-gateway";
import { compareHlc, decodeHlc } from "@leadfair/sync-core";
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

/** The model call blocks until the test releases it (inside the 2 s backfill call deadline). */
function gate(answer: () => string) {
  let release!: () => void;
  let started!: () => void;
  const isStarted = new Promise<void>((r) => (started = r));
  const released = new Promise<void>((r) => (release = r));
  llm.seen = [];
  llm.script = async () => {
    started();
    await released;
    return answer();
  };
  return { isStarted, release };
}

let h: Harness;
before(async () => {
  h = await harness({
    extractor: new CardPipeline(llm),
    app: { extractRate: { perPrincipalPerMin: 1000, perTenantPerMin: 1000 }, backfillCap: 1000 },
  });
});
after(() => h?.stop());

const row = async (w: { tenantId: string }, id: string) =>
  (
    await h.db.read(w.tenantId, (q) =>
      q.query(
        "select status, contact, field_hlc, review_reasons, extraction_attempts, captured_at from lead where id = $1",
        [id],
      ),
    )
  ).rows[0];
const runs = async (w: { tenantId: string }, id: string) =>
  (
    await h.db.read(w.tenantId, (q) =>
      q.query("select count(*)::int as n from extraction_run where lead_id = $1", [id]),
    )
  ).rows[0].n as number;
const settle = () => new Promise((r) => setTimeout(r, 1200));

/** An offline card scan as the app uploads it: image, no contact fields, completed. */
function cardLead(d: TestDevice, eventId: string) {
  const m = d.create(eventId, { source: "card", answers: { interest: ["Drives"], followup: "Call" }, completed: true });
  m.patches.push({ path: "cardImage", value: PNG, hlc: d.hlc.now(), base: null });
  return m;
}

describe("offline card lead through the extraction pipeline", () => {
  // @relation(REQ-F-021, REQ-F-037, scope=range_start)
  test("extracted exactly once; an e-mail typed during extraction survives; later edits do not re-extract", async () => {
    const w = await h.workspace("OfflineExtract");
    const g = gate(() => modelCardJson(good));
    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await g.isStarted;
    // the visitor's private e-mail typed at the booth while the model runs
    const e = await d.send(h, w.deviceKey, [d.edit(m.id, { "contact.email": "typed@visitor.de" })]);
    assert.equal(e.json.applied.length, 1, e.text);
    g.release();

    const crm = h.fakeCrm(w.tenantId);
    await h.until(() => crm.contacts.size === 1, 20_000);
    const c = [...crm.contacts.values()][0]! as Record<string, string>;
    assert.equal(c.email, "typed@visitor.de", "the CRM gets the typed e-mail, not the card's");
    assert.equal(c.lastName, "Brückner", "empty fields are filled from the card");
    assert.equal(c.company, "Weser Antriebe GmbH");

    const r = await row(w, m.id);
    assert.equal(r.contact.email, "typed@visitor.de");
    assert.equal(r.extraction_attempts, 1);
    assert.equal(await runs(w, m.id), 1, "one extraction_run");
    // field clocks: the typed value keeps the device clock; extracted fields carry a server stamp below the capture time
    assert.equal(decodeHlc(r.field_hlc["contact.email"]).node, d.id);
    const fill = decodeHlc(r.field_hlc["contact.lastName"]);
    assert.equal(fill.node, "server");
    assert.ok(fill.wall < new Date(r.captured_at).getTime(), "extraction fill is stamped below the capture time");

    // an edit after the CRM push is pushed again; it neither re-extracts nor holds the lead
    const calls = llm.seen.length;
    assert.equal((await d.send(h, w.deviceKey, [d.edit(m.id, { "contact.phone": "+495111111111" })])).status, 200);
    await h.until(
      async () => (crm.contacts.values().next().value as Record<string, string>).phone === "+495111111111",
      20_000,
    );
    await settle();
    assert.equal(llm.seen.length, calls, "no second model call");
    assert.equal(await runs(w, m.id), 1);
    assert.equal((await row(w, m.id)).status, "synced");
    assert.equal(crm.contacts.size, 1, "same CRM contact, no duplicate");
  });
  // @relation(REQ-F-021, REQ-F-037, scope=range_end)

  // @relation(REQ-NF-067, REQ-F-071, scope=range_start)
  test("an injection-flagged card synced offline is held in needs_review; device edits while held stay; approval releases once", async () => {
    const w = await h.workspace("OfflineHold");
    const g = gate(() => modelCardJson({ ...good, suspicious: true }));
    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await g.isStarted;
    assert.equal((await d.send(h, w.deviceKey, [d.edit(m.id, { "contact.firstName": "Jo" })])).json.applied.length, 1);
    g.release();

    await h.until(async () => (await row(w, m.id))?.status === "needs_review", 20_000);
    let r = await row(w, m.id);
    assert.ok(r.review_reasons.includes("injection_suspected"), String(r.review_reasons));
    assert.equal(r.contact.firstName, "Jo", "device edit made during extraction is kept");
    // the device keeps editing the held lead: it stays held, nothing reaches the CRM, no second extraction
    assert.equal((await d.send(h, w.deviceKey, [d.edit(m.id, { notes: "met at hall 4" })])).status, 200);
    await settle();
    r = await row(w, m.id);
    assert.equal(r.status, "needs_review");
    assert.equal(h.fakeCrm(w.tenantId).contacts.size, 0, "no CRM write while held");
    assert.equal(await runs(w, m.id), 1);
    assert.equal(r.extraction_attempts, 1);

    // reviewer corrects the company and approves: one push, and the correction outranks the device's older clocks
    const ap = await h.call("POST", `/api/leads/${m.id}/review`, {
      token: w.ownerToken,
      body: { action: "approve", contact: { ...r.contact, company: "Weser Antriebe GmbH (checked)" } },
    });
    assert.equal(ap.status, 200, ap.text);
    // the CRM write lands before the push commits status 'synced' (polling the CRM alone would race that commit)
    await h.until(
      async () => h.fakeCrm(w.tenantId).contacts.size === 1 && (await row(w, m.id)).status === "synced",
      20_000,
    );
    r = await row(w, m.id);
    assert.equal(r.status, "synced");
    for (const [k, v] of Object.entries(r.field_hlc as Record<string, string>)) {
      if (k !== "contact.company")
        assert.ok(compareHlc(r.field_hlc["contact.company"], v) >= 0, `review stamp orders after ${k}`);
    }
    // a device edit after the release is pushed again, never held again
    assert.equal((await d.send(h, w.deviceKey, [d.edit(m.id, { "contact.jobTitle": "Head of Sales" })])).status, 200);
    await h.until(
      async () =>
        (h.fakeCrm(w.tenantId).contacts.values().next().value as Record<string, string>).jobTitle === "Head of Sales" &&
        (await row(w, m.id)).status === "synced",
      20_000,
    );
    assert.equal((await row(w, m.id)).status, "synced");
  });
  // @relation(REQ-NF-067, REQ-F-071, scope=range_end)

  // @relation(REQ-NF-001, scope=range_start)
  test("an unreadable offline card ends in needs_review after one extraction (no loop)", async () => {
    const w = await h.workspace("OfflineUnreadable");
    llm.seen = [];
    llm.script = () => modelCardJson({ legible: false });
    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await h.until(async () => (await row(w, m.id))?.status === "needs_review", 20_000);
    await settle();
    assert.equal(await runs(w, m.id), 1);
    assert.ok(llm.seen.length <= 2, `at most fast + slow (${llm.seen.length})`);
    assert.ok((await row(w, m.id)).review_reasons.includes("not_legible"));
  });
  // @relation(REQ-NF-001, scope=range_end)
});

describe("extraction result merges through the HLC field clocks", () => {
  // @relation(REQ-F-037, scope=range_start)
  test("ADR-003 a device edit queued offline before the extraction finished, uploaded after it, beats the extracted value", async () => {
    const w = await h.workspace("HlcMerge");
    const g = gate(() => modelCardJson(good));
    const d = new TestDevice();
    const m = cardLead(d, w.eventId);
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await g.isStarted;
    // the phone goes offline and the user corrects the surname; the edit is stamped now, uploaded later
    const offlineEdit = d.edit(m.id, { "contact.lastName": "Brueckner-Hahn" });
    g.release();
    await h.until(async () => (await row(w, m.id))?.extraction_attempts === 1, 20_000);
    let r = await row(w, m.id);
    assert.equal(r.contact.lastName, "Brückner", "extraction filled the empty field");

    assert.equal((await d.send(h, w.deviceKey, [offlineEdit])).json.applied.length, 1);
    r = await row(w, m.id);
    assert.equal(r.contact.lastName, "Brueckner-Hahn", "the device edit wins over the extraction fill");
    assert.equal(r.field_hlc["contact.lastName"], offlineEdit.patches[0]!.hlc);
    assert.equal(r.contact.company, "Weser Antriebe GmbH", "other extracted fields stay");
    const log = await h.db.read(w.tenantId, (q) =>
      q.query("select losing_value, side from conflict_log where entity_id = $1 and field = 'contact.lastName'", [
        m.id,
      ]),
    );
    assert.deepEqual(
      log.rows.map((x) => [x.losing_value, x.side]),
      [["Brückner", "overwritten"]],
      "the overwritten extraction value is logged",
    );
    // the CRM ends with the device's value (re-push after the edit)
    await h.until(
      async () => [...h.fakeCrm(w.tenantId).contacts.values()].some((c: any) => c.lastName === "Brueckner-Hahn"),
      20_000,
    );
  });
  // @relation(REQ-F-037, scope=range_end)

  test("ADR-003 authoritative re-run replaces only unchanged AI values, and a later offline device edit still wins", async () => {
    const w = await h.workspace("HlcRerun");
    // sync /api/extract: the fast result lacks the company and has a typo; the slow path hangs (not authoritative)
    let sync = true;
    llm.seen = [];
    llm.script = (req) => {
      if (req.model === "claude-haiku-5-5")
        return modelCardJson({ ...good, fields: { ...good.fields, company: undefined, job_title: "Vertriebsleitr" } });
      return sync ? new Promise<string>(() => {}) : modelCardJson(good);
    };
    const d = new TestDevice();
    const m = d.create(w.eventId, { source: "card", answers: { interest: ["Drives"], followup: "Call" } });
    const ex = await h.call("POST", "/api/extract", { token: w.deviceKey, body: { image: PNG, leadId: m.id } });
    assert.equal(ex.status, 200, ex.text);
    assert.equal(ex.json.authoritative, false);
    sync = false;
    // the app writes the AI values into the lead, the user corrects the first name, and completes it
    for (const [k, v] of Object.entries(ex.json.fields as Record<string, string>))
      m.patches.push({
        path: `contact.${k}`,
        value: k === "firstName" ? "Jonas-Peter" : v,
        hlc: d.hlc.now(),
        base: null,
      });
    m.patches.push({ path: "cardImage", value: PNG, hlc: d.hlc.now(), base: null });
    m.patches.push({ path: "completedAt", value: new Date().toISOString(), hlc: d.hlc.now(), base: null });
    // an edit the phone makes after the AI write but uploads only after the re-run
    const later = d.edit(m.id, { "contact.jobTitle": "Sales Director" });
    assert.equal((await d.send(h, w.deviceKey, [m])).status, 200);
    await h.until(async () => (await row(w, m.id))?.extraction_attempts === 1, 20_000);
    let r = await row(w, m.id);
    assert.equal(r.contact.company, "Weser Antriebe GmbH", "missing field filled");
    assert.equal(r.contact.jobTitle, "Vertriebsleiter", "unchanged AI value replaced by the authoritative one");
    assert.equal(r.contact.firstName, "Jonas-Peter", "user correction kept");
    assert.equal(decodeHlc(r.field_hlc["contact.jobTitle"]).node, "server");
    assert.ok(
      compareHlc(r.field_hlc["contact.jobTitle"], later.patches[0]!.hlc) < 0,
      "re-run stamp sits just above the AI write, below the later edit",
    );

    assert.equal((await d.send(h, w.deviceKey, [later])).json.applied.length, 1);
    r = await row(w, m.id);
    assert.equal(r.contact.jobTitle, "Sales Director", "the later device edit wins over the re-run");
    assert.equal(await runs(w, m.id), 2, "one sync run + one authoritative backfill run");
    await h.until(
      async () => [...h.fakeCrm(w.tenantId).contacts.values()].some((c: any) => c.jobTitle === "Sales Director"),
      20_000,
    );
  });
});
