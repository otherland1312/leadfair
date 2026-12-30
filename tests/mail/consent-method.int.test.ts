// Integration of sync and mail: the consent payload's `method` and `textVersionId`
// survive the domain schema on every write path (web PUT, sync upload) and land in consent_record, so
// a spoken consent is recorded as spoken (not "checkbox") with the text version the phone showed.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { Consent } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestDevice, deviceFor } from "../helpers/sync.ts";
import { boothConsent } from "../helpers/mail-ready.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const rec = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select method, text_version_id, notice_version, language, recorded_by from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'",
        [ws.tenantId, leadId],
      ),
    )
  ).rows[0];

async function publish(ws: Ws, language: "de" | "en") {
  const r = await h.call("POST", "/api/consent-notices", {
    token: ws.ownerToken,
    body: {
      purpose: "marketing_email",
      language,
      version: "v3",
      body: language === "de" ? "Ja, Sie dürfen mir Angebote per E-Mail senden." : "Yes, you may e-mail me offers.",
    },
  });
  assert.equal(r.status, 201, r.text);
  return r.json.id as string;
}

// @relation(REQ-F-100, US-230, US-117, scope=range_start)
describe("consent method and text version", () => {
  test("the domain schema keeps method and textVersionId and refuses unknown methods", () => {
    const id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
    const c = Consent.parse({
      marketingEmail: true,
      capturedAt: "2026-11-28T10:00:00Z",
      noticeVersion: "v3",
      method: "spoken",
      textVersionId: id,
      recordedBy: "x",
    });
    assert.deepEqual([c.method, c.textVersionId, (c as Record<string, unknown>).recordedBy], ["spoken", id, undefined]);
    assert.equal(
      Consent.safeParse({ marketingEmail: true, capturedAt: "x", noticeVersion: "v", method: "visitor" }).success,
      false,
    );
    assert.equal(
      Consent.parse({ marketingEmail: true, capturedAt: "x", noticeVersion: "v" }).method,
      undefined,
      "older apps stay valid",
    );
  });

  // @relation(US-230-AC2, scope=range_start)
  test("web PUT: a spoken consent is stored as spoken with the German text version shown", async () => {
    const ws = await h.workspace("Cmethod");
    const de = await publish(ws, "de");
    const l = h.lead(ws.eventId, {
      contact: { lastName: "Muster", email: "m@visitor.example" },
      consent: boothConsent({ method: "spoken", textVersionId: de, noticeVersion: "stale", language: "en" }),
    });
    const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    assert.equal(r.status, 200, r.text);
    const x = await rec(ws, l.id);
    assert.deepEqual([x.method, x.text_version_id, x.notice_version, x.language], ["spoken", de, "v3", "de"]);
    assert.match(x.recorded_by, /^apikey:/, "the recorder is the authenticated uploader");
  });
  // @relation(US-230-AC2, scope=range_end)

  // @relation(US-117, scope=range_start)
  test("sync upload: the visitor-screen method and the text version arrive through POST /api/sync/mutations", async () => {
    const ws = await h.workspace("Cmethodsync");
    const en = await publish(ws, "en");
    const token = ws.ownerToken;
    const d = new TestDevice(deviceFor(token));
    const create = d.create(ws.eventId, { contact: { lastName: "Screen", email: "s@visitor.example" } });
    const consent = boothConsent({ method: "visitor_screen", textVersionId: en, noticeVersion: "v3", language: "en" });
    create.patches.push({ path: "consent", value: consent, hlc: d.hlc.now(), base: null });
    create.patches.push({ path: "completedAt", value: new Date().toISOString(), hlc: d.hlc.now(), base: null });
    const r = await d.send(h, token, [create]);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json.rejected ?? [], [], r.text);
    const x = await rec(ws, create.id);
    assert.deepEqual([x.method, x.text_version_id, x.language], ["visitor_screen", en, "en"]);
    // the payload comes back on the device unchanged (sync.lead_v.consent)
    const v = (await h.owner.query("select consent from sync.lead_v where id = $1", [create.id])).rows[0];
    assert.deepEqual([v.consent.method, v.consent.textVersionId], ["visitor_screen", en]);
  });
  // @relation(US-117, scope=range_end)
});
// @relation(REQ-F-100, US-230, US-117, scope=range_end)
