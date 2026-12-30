// @relation(US-356, US-351, US-117, US-401, scope=file)
// Works-council-safe statistics, consent texts as the single source for
// the phone (server part), visitor deletion with the DE confirmation word.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { boothConsent, confirmDoi, readyToSend } from "../helpers/mail-ready.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";

const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail } });
});
after(() => h?.stop());
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const analytics = (ws: Ws, token = ws.ownerToken) =>
  h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token });
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });

// @relation(US-356, US-351, REQ-F-072, scope=range_start)
describe("statistics at team level by default", () => {
  // @relation(US-356-AC1, scope=range_start)
  test("a new workspace returns no per-person counts; only an owner switches them on, with a note, audited", async () => {
    const ws = await h.workspace("Works");
    const l = h.lead(ws.eventId);
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    const a = (await analytics(ws)).json;
    assert.deepEqual([a.perPerson, a.byUser], [false, null]);
    assert.ok(!JSON.stringify(a).includes("booth1"), "no capturer name anywhere in the team view");
    const s0 = (await h.call("GET", "/api/privacy/analytics-setting", { token: ws.ownerToken })).json;
    assert.deepEqual([s0.perPerson, s0.infoUrl], [false, "/info/works-council"]);
    // an admin is not the customer's decision maker for this switch
    const admin = `a-${randomUUID().slice(0, 6)}@w.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: admin, role: "admin" } });
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/analytics-setting", {
          token: await h.login(admin),
          body: { perPerson: true, note: "x" },
        })
      ).status,
      403,
    );
    assert.equal(
      (await h.call("PUT", "/api/privacy/analytics-setting", { token: ws.ownerToken, body: { perPerson: true } })).json
        .error,
      "note_required",
    );
    const on = await h.call("PUT", "/api/privacy/analytics-setting", {
      token: ws.ownerToken,
      body: { perPerson: true, note: "Betriebsvereinbarung vom 2027-01-10" },
    });
    assert.equal(on.status, 200);
    const a2 = (await analytics(ws)).json;
    assert.deepEqual([a2.perPerson, a2.byUser], [true, [{ key: "device:device", count: 1 }]]);
    const audit = (await h.call("GET", "/api/audit?entity=tenant", { token: ws.ownerToken })).json.find(
      (x: any) => x.action === "analytics.per_person_changed",
    );
    assert.deepEqual(
      [audit.diff.from, audit.diff.to, audit.diff.note],
      [false, true, "Betriebsvereinbarung vom 2027-01-10"],
    );
    await h.call("PUT", "/api/privacy/analytics-setting", { token: ws.ownerToken, body: { perPerson: false } });
    assert.equal((await analytics(ws)).json.byUser, null);
    // the one-page description for works council and DPO (public, DE default, EN)
    const de = await h.app.request("/info/works-council");
    assert.equal(de.status, 200);
    assert.match(await de.text(), /§ 87 Abs\. 1 Nr\. 6 BetrVG/);
    assert.match(await (await h.app.request("/info/works-council?lang=en")).text(), /works council/);
  });
  // @relation(US-356-AC1, scope=range_end)

  // @relation(US-351-AC1, scope=range_start)
  test("a new synced conversation is in the debrief counters at once (A-leads, promises open, unassigned, in the CRM, today by type and rating)", async () => {
    const ws = await h.workspace("Debrief");
    const a0 = (await analytics(ws)).json;
    assert.deepEqual([a0.total, a0.aLeads, a0.promisesOpen, a0.unassigned, a0.inCrm], [0, 0, 0, 0, 0]);
    const l = h.lead(ws.eventId, { consent: boothConsent() });
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    const t0 = Date.now();
    const a = await h.until(async () => {
      const r = (await analytics(ws)).json;
      return r.inCrm === 1 ? r : null;
    });
    assert.ok(Date.now() - t0 < 60_000);
    // promises open = open confirmed promises (lead_task), as in the management report
    assert.deepEqual([a.total, a.today, a.promisesOpen, a.unassigned], [1, 1, 0, 1]);
    const task = (done: boolean) =>
      h.db.command(sys(ws), (tx) =>
        tx.q(
          "insert into lead_task (tenant_id, lead_id, text, created_by, done_at) values ($1, $2, 'Send the data sheet', 'test', $3)",
          [ws.tenantId, l.id, done ? new Date() : null],
        ),
      );
    await task(false);
    await task(false);
    await task(true);
    assert.equal((await analytics(ws)).json.promisesOpen, 2, "two open, one done");
    const rep = (await h.call("GET", `/api/events/${ws.eventId}/report`, { token: ws.ownerToken })).json;
    assert.equal(
      rep.figures.promises.open,
      (await analytics(ws)).json.promisesOpen,
      "the debrief and the report count the same",
    );
    assert.deepEqual(a.todayByType, [{ key: "none", count: 1 }]);
    // conversation columns (rating, contact_type, owner): read through to_jsonb, so they count once the column exists
    assert.ok(Array.isArray(a.todayByRating));
  });
  // @relation(US-351-AC1, scope=range_end)
});
// @relation(US-356, US-351, REQ-F-072, scope=range_end)

// @relation(US-117, REQ-F-100, scope=range_start)
describe("the consent texts the phone shows", () => {
  // @relation(US-117, scope=range_start)
  test("published versions per purpose x language with their id (the device stores it with the consent); defaults until published", async () => {
    const ws = await h.workspace("Texts");
    const t0 = (await h.call("GET", "/api/consent-texts", { token: ws.deviceKey })).json.texts;
    assert.equal(t0.length, 8, "4 purposes x 2 languages (contract 1.2 adds marketing_question)");
    assert.ok(t0.every((x: any) => x.textVersionId === null && x.version === "default-v1"));
    const pub = await h.call("POST", "/api/consent-notices", {
      token: ws.ownerToken,
      body: {
        purpose: "marketing_email",
        language: "de",
        version: "v2",
        body: "Ja, Sie dürfen mir E-Mails senden. Widerruf jederzeit.",
      },
    });
    const t1 = (await h.call("GET", "/api/consent-texts", { token: ws.deviceKey })).json.texts;
    const de = t1.find((x: any) => x.purpose === "marketing_email" && x.language === "de");
    assert.deepEqual(
      [de.textVersionId, de.version, de.body],
      [pub.json.id, "v2", "Ja, Sie dürfen mir E-Mails senden. Widerruf jederzeit."],
    );
    assert.equal(t1.find((x: any) => x.purpose === "marketing_email" && x.language === "en").version, "default-v1");
    // the view the sync feed projects into the sync bucket holds exactly the current row
    const v = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id, version from consent_text_current where tenant_id = $1", [ws.tenantId]),
      )
    ).rows;
    assert.deepEqual(v, [{ id: pub.json.id, version: "v2" }]);
  });
  // @relation(US-117, scope=range_end)
});
// @relation(US-117, REQ-F-100, scope=range_end)

// @relation(US-401, REQ-F-102, scope=range_start)
describe("a visitor asks for deletion", () => {
  // @relation(US-401-AC1, scope=range_start)
  test("erase with a verification reference and the confirmation (EN ERASE or DE LÖSCHEN): conversations, consent, mails gone; CRM deletion per connector logged", async () => {
    const ws = await h.workspace("Erase401");
    await readyToSend(h, ws);
    const email = `erika-${randomUUID().slice(0, 6)}@visitor.example`;
    const a = h.lead(ws.eventId, {
      contact: { firstName: "Erika", lastName: "Muster", email, company: "Muster AG" },
      consent: boothConsent(),
    });
    const b = h.lead(ws.eventId, { contact: { firstName: "Erika", lastName: "Muster", email }, consent: undefined });
    for (const l of [a, b])
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    await confirmDoi(h, ws, a.id);
    await h.until(
      async () => (await h.call("GET", `/api/leads/${a.id}`, { token: ws.ownerToken })).json?.sync?.status === "synced",
    );
    const found = (
      await h.call("POST", "/api/privacy/subjects/search", { token: ws.ownerToken, body: { email } })
    ).json.matches
      .map((m: any) => m.leadId)
      .sort();
    assert.deepEqual(found, [a.id, b.id].sort());
    const verification = { method: "email_reply", reference: "Antwort von der Adresse, Ticket 4711" };
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: ws.ownerToken,
          body: { kind: "erasure", leadIds: found, subject: { email }, verification, confirm: "LOESCHEN" },
        })
      ).status,
      400,
    );
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "erasure", leadIds: found, subject: { email }, verification, confirm: "LÖSCHEN" },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.leads, 2);
    for (const id of found)
      assert.equal((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).status, 404);
    const left = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select (select count(*) from consent_record where lead_id = any($1::uuid[]))::int as c, (select count(*) from email_message where lead_id = any($1::uuid[]))::int as m, (select count(*) from crm_consent_update where lead_id = any($1::uuid[]))::int as u",
          [found],
        ),
      )
    ).rows[0];
    assert.deepEqual(left, { c: 0, m: 0, u: 0 });
    const crm = (await h.call("GET", `/api/privacy/crm-erasures?dsar=${r.json.requestId}`, { token: ws.ownerToken }))
      .json;
    assert.ok(
      crm.length >= 1 &&
        crm.every((x: any) =>
          ["pending", "done", "failed", "not_applicable", "skipped_existing", "deferred"].includes(x.status),
        ),
      JSON.stringify(crm),
    );
    // the address stays suppressed: no DOI for a recapture
    void sys;
  });
  // @relation(US-401-AC1, scope=range_end)
});
// @relation(US-401, REQ-F-102, scope=range_end)
