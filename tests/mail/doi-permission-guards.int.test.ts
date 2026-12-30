// Edge cases of double opt-in, marketing permission, unsubscribe, SES notifications, privacy evidence and the
// visitor-facing mail and pages. Tags: US id.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness, TEST_HASH_SECRET, TEST_DKIM_KEY } from "../helpers/harness.ts";
import {
  boothConsent,
  confirmDoi,
  dnsStub,
  doiLinks,
  formPost,
  publish,
  readyToSend,
  setPolicy,
} from "../helpers/mail-ready.ts";
import { MemoryMailProvider, type MailMessage } from "../../apps/api/src/followup/mail.ts";
import { reverifyDomain, runDoi, sweepMail } from "../../apps/api/src/mail/doi.ts";
import { sweepTenant } from "../../apps/api/src/privacy/retention.ts";
import { tenantHashKey } from "../../apps/api/src/repo.ts";
import { unsubscribeToken } from "../../apps/api/src/mail/tokens.ts";

process.env.TRUST_PROXY = "1";
process.env.MAIL_EVENTS_SECRET = "review-mail-events-secret-0123456789";
const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const deps = () => ({
  db: h.db,
  jobs: h.jobs,
  hashSecret: TEST_HASH_SECRET,
  dkimKey: TEST_DKIM_KEY,
  mail,
  publicUrl: "http://localhost:8787",
  limits: { requirePaidLicence: true, dailyCapPerTenant: 200, perRecipientPer24h: 3, newWorkspaceDays: 3 },
});
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const addr = () => `v-${randomUUID().slice(0, 8)}@visitor.example`;
const rec = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select * from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'", [
        ws.tenantId,
        leadId,
      ]),
    )
  ).rows[0];
const mailsTo = (to: string) => mail.sent.filter((m) => m.to === to);
const doiOf = async (to: string, n = 1): Promise<MailMessage> =>
  (await h.until(() =>
    mailsTo(to).filter((m) => /confirm|bestätigen/i.test(m.subject)).length >= n
      ? mailsTo(to).filter((m) => /confirm|bestätigen/i.test(m.subject))[n - 1]!
      : null,
  ))!;
const sentRec = (ws: Ws, leadId: string) =>
  h.until(async () => ((await rec(ws, leadId))?.doi_sent_at ? rec(ws, leadId) : null));
const send = (ws: Ws, id: string) =>
  h.call("POST", `/api/leads/${id}/follow-up`, {
    token: ws.ownerToken,
    body: { idempotencyKey: randomUUID().replace(/-/g, "") },
  });
async function capture(ws: Ws, over: Record<string, unknown> = {}, consent: Record<string, unknown> = {}) {
  const l = h.lead(ws.eventId, {
    contact: { firstName: "Erika", lastName: "Muster", email: addr(), company: "Muster AG" },
    consent: boothConsent(consent),
    ...over,
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  return l as typeof l & { contact: { email: string } };
}
const put = (ws: Ws, l: any) => h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
/** an address edit as every write path does it (console, sync, /v1): the DB trigger acts on the column */
const setEmail = (ws: Ws, id: string, email: string) =>
  h.db.command(sys(ws), (tx) =>
    tx.q(
      "update lead set contact = contact || jsonb_build_object('email', $3::text) where tenant_id = $1 and id = $2",
      [ws.tenantId, id, email],
    ),
  );
/** quote-aware CSV cell lookup: first data row, column by header name */
function csvCell(csv: string, col: string): string | undefined {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = "";
  let q = false;
  const t = csv.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const ch = t[i]!;
    if (q) {
      if (ch === '"' && t[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      row.push(cur);
      cur = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && t[i + 1] === "\n") i++;
      row.push(cur);
      rows.push(row);
      row = [];
      cur = "";
    } else cur += ch;
  }
  if (cur || row.length) {
    row.push(cur);
    rows.push(row);
  }
  return rows[1]?.[rows[0]!.indexOf(col)];
}

describe("the DOI is bound to the address", () => {
  // @relation(US-235-AC2, US-341-AC2, scope=range_start)
  test("confirmed for A, address changed to B: no follow-up to B, a new DOI cycle mails B", async () => {
    const ws = await h.workspace("BindA");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const m1 = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    assert.equal((await formPost(h, doiLinks(m1.text).confirm!, { lang: "en" })).status, 200);
    assert.equal((await send(ws, l.id)).status, 202, "A confirmed: allowed");
    const b = addr();
    await setEmail(ws, l.id, b);
    const r = await rec(ws, l.id);
    assert.deepEqual([r.doi_status, r.doi_confirmed_at, r.doi_recipient_hash], ["pending", null, null]);
    const fu = await send(ws, l.id);
    assert.deepEqual([fu.status, fu.json.reason], [409, "doi_pending"]);
    const m2 = await doiOf(b);
    // the old link belongs to the old cycle
    const stale = await formPost(h, doiLinks(m1.text).confirm!, { lang: "en" });
    assert.equal(stale.status, 410);
    assert.match(await stale.text(), /older request/);
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
    await sentRec(ws, l.id);
    assert.equal((await formPost(h, doiLinks(m2.text).confirm!, { lang: "en" })).status, 200);
    assert.equal((await send(ws, l.id)).status, 202, "B confirmed for B");
  });
  // @relation(US-235-AC2, US-341-AC2, scope=range_end)

  // @relation(US-235-AC1, scope=range_start)
  test("a typo fix after the DOI mail re-sends the DOI to the corrected address", async () => {
    const ws = await h.workspace("BindTypo");
    await readyToSend(h, ws);
    const l = await capture(ws, { contact: { firstName: "Erika", lastName: "Muster", email: "erika@visitr.example" } });
    await doiOf("erika@visitr.example");
    await sentRec(ws, l.id);
    const fixed = addr();
    await setEmail(ws, l.id, fixed);
    await doiOf(fixed);
    const r = await sentRec(ws, l.id);
    assert.equal(r.doi_cycle, 2);
    // same address in another case: no new cycle
    await setEmail(ws, l.id, fixed.toUpperCase());
    assert.equal((await rec(ws, l.id)).doi_cycle, 2);
  });
  // @relation(US-235-AC1, scope=range_end)
});

describe("one DOI per consent cycle", () => {
  // @relation(US-235-AC1, scope=range_start)
  test("untick + re-tick: the new cycle gets its own mail; the old link never confirms it", async () => {
    const ws = await h.workspace("Cycle");
    await readyToSend(h, ws);
    const l = h.lead(ws.eventId, {
      completedAt: undefined,
      contact: { firstName: "Erika", lastName: "Muster", email: addr() },
      consent: boothConsent(),
    });
    await put(ws, l);
    const m1 = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    await put(ws, { ...l, consent: { ...l.consent, marketingEmail: false } });
    await put(ws, { ...l, consent: { ...l.consent, marketingEmail: true, capturedAt: new Date().toISOString() } });
    const m2 = await doiOf(l.contact.email, 2);
    assert.notEqual(doiLinks(m1.text).confirm, doiLinks(m2.text).confirm);
    await sentRec(ws, l.id);
    assert.equal((await formPost(h, doiLinks(m1.text).confirm!, { lang: "en" })).status, 410, "old cycle");
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
    assert.equal((await formPost(h, doiLinks(m2.text).confirm!, { lang: "en" })).status, 200);
    assert.equal((await rec(ws, l.id)).doi_status, "confirmed");
  });
  // @relation(US-235-AC1, scope=range_end)

  // @relation(US-235, scope=range_start)
  test("'no thanks' is final for its cycle; a re-tick after it is not confirmed by the old link", async () => {
    const ws = await h.workspace("Final");
    await readyToSend(h, ws);
    const l = h.lead(ws.eventId, {
      completedAt: undefined,
      contact: { firstName: "Erika", lastName: "Muster", email: addr() },
      consent: boothConsent(),
    });
    await put(ws, l);
    const m1 = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    await formPost(h, doiLinks(m1.text).decline!, { lang: "en" });
    assert.equal((await formPost(h, doiLinks(m1.text).confirm!, { lang: "en" })).status, 200);
    assert.equal((await rec(ws, l.id)).doi_status, "declined", "confirm after decline is refused");
    await put(ws, { ...l, consent: { ...l.consent, marketingEmail: false } });
    await put(ws, { ...l, consent: { ...l.consent, marketingEmail: true, capturedAt: new Date().toISOString() } });
    const r = await rec(ws, l.id);
    assert.equal(r.doi_status, "pending");
    assert.equal((await formPost(h, doiLinks(m1.text).confirm!, { lang: "en" })).status, 410);
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
    // the address said no: suppressed, no new DOI mail
    assert.equal(await runDoi(deps(), ws.tenantId, r.id, "doi"), "block:suppressed");
  });
  // @relation(US-235, scope=range_end)
});

describe("one derived marketing permission everywhere", () => {
  // @relation(US-341-AC2, scope=range_start)
  test("/v1, CSV, the grid, the lead detail and the CRM note show permission only after the DOI click, and not after an unsubscribe", async () => {
    const ws = await h.workspace("Derived");
    await readyToSend(h, ws);
    const l = await capture(ws);
    await h.until(
      async () => (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json?.sync?.status === "synced",
    );
    const view = async () => ({
      v1: (await h.call("GET", `/v1/leads/${l.id}/consent`, { token: ws.deviceKey })).json.marketingEmail,
      csv: (await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken })).text,
      grid: (await h.call("GET", `/api/dashboard/leads?event=${ws.eventId}`, { token: ws.ownerToken })).json.items.find(
        (x: any) => x.id === l.id,
      ),
      detail: (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json,
    });
    const csvFlag = (csv: string) => csvCell(csv, "consentMarketingEmail");
    const v0 = await view();
    assert.deepEqual(
      [v0.v1, csvFlag(v0.csv), v0.grid.consent, v0.grid.marketing.state, v0.detail.marketingPermission],
      [false, "false", false, "pending", false],
    );
    // the CRM note of the push says "not yet"
    const note = h.fakeCrm(ws.tenantId).notes.at(-1)?.body ?? "";
    assert.match(note, /Marketing email consent: not yet/);
    await confirmDoi(h, ws, l.id);
    const v1 = await view();
    assert.deepEqual(
      [v1.v1, csvFlag(v1.csv), v1.grid.consent, v1.grid.marketing.state, v1.detail.marketingPermission],
      [true, "true", true, "confirmed", true],
    );
    const m = mailsTo(l.contact.email)[0]!;
    await formPost(h, doiLinks(m.text).unsubscribe!, { "List-Unsubscribe": "One-Click" });
    const v2 = await view();
    assert.deepEqual(
      [v2.v1, csvFlag(v2.csv), v2.grid.consent, v2.grid.marketing.state, v2.detail.marketingPermission],
      [false, "false", false, "unsubscribed", false],
    );
    assert.equal(v2.detail.consents.find((c: any) => c.purpose === "marketing_email").state, "unsubscribed");
    assert.deepEqual(v2.detail.followUps, [], "the DOI mail is not a follow-up");
    assert.equal(v2.detail.visitorMails[0].kind, "doi");
  });
  // @relation(US-341-AC2, scope=range_end)
});

describe("unsubscribe does not depend on the mail copy", () => {
  // @relation(US-404-AC1, scope=range_start)
  test("after copy retention the unsubscribe link still suppresses and withdraws; the DOI copy is kept as evidence", async () => {
    const ws = await h.workspace("Retain");
    await readyToSend(h, ws);
    const l = await capture(ws);
    await confirmDoi(h, ws, l.id);
    assert.equal((await send(ws, l.id)).status, 202);
    const fu = await h.until(() => mailsTo(l.contact.email).find((x) => !/confirm/i.test(x.subject)) ?? null);
    // copy retention: shorten followUpCopiesDays to its floor and age every copy
    await h.db.command(sys(ws), (tx) =>
      tx.q("update email_message set created_at = now() - interval '400 days' where tenant_id = $1", [ws.tenantId]),
    );
    const r = await sweepTenant(h.db, h.jobs, ws.tenantId, tenantHashKey(TEST_HASH_SECRET, ws.tenantId), new Date());
    assert.equal(r.followUpCopies, 1, "the follow-up copy goes");
    const left = (
      await h.db.read(ws.tenantId, (q) => q.query("select kind from email_message where tenant_id = $1", [ws.tenantId]))
    ).rows.map((x) => x.kind);
    assert.deepEqual(left, ["doi"], "the DOI mail stays (consent evidence)");
    const res = await formPost(h, new URL(fu!.listUnsubscribe!).pathname, { "List-Unsubscribe": "One-Click" });
    assert.equal(res.status, 200);
    assert.ok((await rec(ws, l.id)).withdrawn_at, "withdrawn without the mail copy");
    assert.deepEqual([(await send(ws, l.id)).json.reason], ["consent_withdrawn"]);
  });
  // @relation(US-404-AC1, scope=range_end)
});

describe("SES notifications", () => {
  // @relation(US-343, scope=range_start)
  test("a recorded SES event-publishing bounce and an identity complaint (X-LC-Ref) are applied; a broken message is a 400", async () => {
    const ws = await h.workspace("Ses");
    await readyToSend(h, ws);
    const a = await capture(ws);
    const b = await capture(ws);
    await confirmDoi(h, ws, a.id);
    await confirmDoi(h, ws, b.id);
    const msg = async (id: string) =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select id from email_message where lead_id = $1 and kind = 'doi'", [id]),
        )
      ).rows[0].id as string;
    const secret = process.env.MAIL_EVENTS_SECRET!;
    const sns = (m: unknown) => ({
      Type: "Notification",
      MessageId: randomUUID(),
      TopicArn: "arn:aws:sns:eu-central-1:111122223333:leadfair-ses-events",
      Message: JSON.stringify(m),
    });
    // event publishing record of the configuration set (shape of the SES docs, "Bounce" event)
    const bounce = {
      eventType: "Bounce",
      bounce: {
        feedbackId: "0102018f-bounce-1",
        bounceType: "Permanent",
        bounceSubType: "General",
        bouncedRecipients: [{ emailAddress: "x@visitor.example", action: "failed", status: "5.1.1" }],
        timestamp: new Date().toISOString(),
      },
      mail: {
        timestamp: new Date().toISOString(),
        source: "messe@kessler.example",
        sourceArn: "arn:aws:ses:eu-central-1:111122223333:identity/kessler.example",
        sendingAccountId: "111122223333",
        messageId: "0102018f-ses-1",
        destination: ["x@visitor.example"],
        tags: {
          "ses:configuration-set": ["leadfair-events"],
          lc_tenant: [ws.tenantId],
          lc_message: [await msg(a.id)],
          lc_kind: ["doi"],
        },
      },
    };
    assert.deepEqual((await h.call("POST", `/mail/events/ses/${secret}`, { body: sns(bounce) })).json.results, [
      "applied",
    ]);
    // identity notification (no tags), the reference from the X-LC-Ref header
    const ref = unsubscribeToken(tenantHashKey(TEST_HASH_SECRET, ws.tenantId), ws.tenantId, await msg(b.id));
    const complaint = {
      notificationType: "Complaint",
      complaint: {
        feedbackId: "0102018f-complaint-1",
        complaintFeedbackType: "abuse",
        complainedRecipients: [{ emailAddress: "y@visitor.example" }],
        timestamp: new Date().toISOString(),
      },
      mail: {
        messageId: "0102018f-ses-2",
        source: "messe@kessler.example",
        headers: [
          { name: "From", value: "x" },
          { name: "X-LC-Ref", value: ref },
        ],
      },
    };
    assert.deepEqual((await h.call("POST", `/mail/events/ses/${secret}`, { body: sns(complaint) })).json.results, [
      "applied",
    ]);
    assert.ok((await rec(ws, b.id)).withdrawn_at);
    assert.equal(
      (await h.call("POST", `/mail/events/ses/${secret}`, { body: { Type: "Notification", Message: "{not json" } }))
        .status,
      400,
    );
    const sup = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select reason from suppression where tenant_id = $1 order by reason", [ws.tenantId]),
      )
    ).rows.map((r) => r.reason);
    assert.deepEqual(sup, ["bounced", "complained"]);
    // the mail carries the configuration set header when the relay has one
    const { buildMime } = await import("../../apps/api/src/followup/mail.ts");
    assert.match(
      buildMime({ ...mailsTo(a.contact.email)[0]!, configurationSet: "leadfair-events" }),
      /^X-SES-CONFIGURATION-SET: leadfair-events\r$/m,
    );
    assert.doesNotMatch(
      buildMime(mailsTo(a.contact.email)[0]!),
      new RegExp(ws.tenantId),
      "minor 9: no tenant id in clear in the headers",
    );
  });
  // @relation(US-343, scope=range_end)
});

describe("privacy evidence and works council", () => {
  // @relation(US-401, scope=range_start)
  test("the Art. 15 export holds the DOI evidence (confirm time, IP, languages, cycle, recorder)", async () => {
    const ws = await h.workspace("Dsar");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const m = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    await formPost(h, doiLinks(m.text).confirm!, { lang: "en" }, "198.51.100.77");
    const out = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "access",
        leadIds: [l.id],
        subject: { email: l.contact.email },
        verification: { method: "email_reply", reference: "ticket 9" },
      },
    });
    assert.equal(out.status, 200, out.text);
    const cr = out.json.consentRecords.find((x: any) => x.purpose === "marketing_email");
    assert.deepEqual(
      [cr.doi_status, cr.doi_ip, cr.doi_mail_language, cr.doi_cycle],
      ["confirmed", "198.51.100.77", "en", 1],
    );
    assert.ok(cr.doi_confirmed_at && cr.recorded_by);
    assert.ok(out.json.consentHistory.some((x: any) => x.change === "doi_confirmed" && x.ip === "198.51.100.77"));
    assert.ok(out.json.followUps.some((x: any) => x.kind === "doi"));
  });
  // @relation(US-401, scope=range_end)

  // @relation(US-356-AC1, scope=range_start)
  test("exports and the grid carry no capturer while per-person numbers are off; on, people are counted by sign-in", async () => {
    const ws = await h.workspace("Pers");
    const l = h.lead(ws.eventId, { capturedBy: "booth-tablet-1" });
    await put(ws, l);
    const csv = (await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken })).text;
    assert.ok(!csv.includes("booth-tablet-1"), "no capturer in the CSV");
    assert.equal(
      (await h.call("GET", `/api/dashboard/leads?event=${ws.eventId}`, { token: ws.ownerToken })).json.items[0]
        .capturedBy,
      null,
    );
    assert.equal(
      (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json.lead.capturedBy,
      "booth-tablet-1",
      "the detail keeps it",
    );
    await h.call("PUT", "/api/privacy/analytics-setting", {
      token: ws.ownerToken,
      body: { perPerson: true, note: "BV 2027-01" },
    });
    assert.ok(
      (await h.call("GET", `/api/leads.csv?event=${ws.eventId}`, { token: ws.ownerToken })).text.includes(
        "booth-tablet-1",
      ),
    );
    const a = (await h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.deepEqual(a.byUser, [{ key: "device:device", count: 1 }], "a shared device key, not a person");
    const st = (await h.call("GET", "/api/privacy/analytics-setting", { token: ws.ownerToken })).json;
    assert.equal(st.updatedBy, ws.ownerEmail, "the member's e-mail");
    const info = await (await h.app.request("/info/works-council")).text();
    assert.match(info, /Exporte \(CSV, Excel\) und die Lead-Liste enthalten dann keine Spalte/);
  });
  // @relation(US-356-AC1, scope=range_end)
});

describe("visitor-facing mail, pages and settings (server side)", () => {
  // @relation(US-341, scope=range_start)
  test("follow-ups default to the company as sender; the event name as sender is refused", async () => {
    const ws = await h.workspace("KesslerAntriebe");
    const t = (await h.call("GET", `/api/events/${ws.eventId}/follow-up-template`, { token: ws.ownerToken })).json;
    assert.equal(t.defaultTemplate.fromName, "KesslerAntriebe");
    const bad = await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
      token: ws.ownerToken,
      body: { version: 0, template: { ...t.defaultTemplate, fromName: "KesslerAntriebe Messe" } },
    });
    assert.deepEqual([bad.status, bad.json.error], [422, "from_name_is_event"]);
  });
  // @relation(US-341, scope=range_end)

  // @relation(US-235-AC1, US-233-AC2, scope=range_start)
  test("the DOI mail is text + HTML with a button, short links, a link-host note and the linked notice; without a privacy URL it waits", async () => {
    const ws = await h.workspace("Html");
    await readyToSend(h, ws);
    await setPolicy(h, ws, { privacyUrl: null });
    const l = await capture(ws, {}, { language: "de" });
    await h.until(async () => ((await rec(ws, l.id))?.doi_block === "privacy_url_missing" ? true : null));
    assert.equal(mailsTo(l.contact.email).length, 0);
    assert.deepEqual((await h.call("GET", "/api/mail/policy", { token: ws.ownerToken })).json.missing, ["privacy_url"]);
    await setPolicy(h, ws);
    assert.equal((await rec(ws, l.id)).doi_retry_at, null, "released for the next sweep");
    await sweepMail(deps(), ws.tenantId);
    const m = await doiOf(l.contact.email);
    assert.match(
      m.html!,
      /<a href="http:\/\/localhost:8787\/doi\/[A-Za-z0-9_-]{72}\?lang=de"[^>]*>Ja, ich bestätige<\/a>/,
    );
    assert.match(m.text, /Guten Tag Erika Muster,/, "personal salutation");
    assert.match(m.text, /Die Links führen zu localhost:8787, dem Dienstleister von Html/);
    assert.match(m.text, /Vollständige Datenschutzhinweise: https:\/\/kessler\.example\/datenschutz/);
    assert.match(m.text, /Verantwortlich: Html, datenschutz@kessler\.example/);
    assert.equal(m.replyTo, "datenschutz@kessler.example");
    assert.ok(doiLinks(m.text).confirm!.length < 90, "short link");
  });
  // @relation(US-235-AC1, US-233-AC2, scope=range_end)

  // @relation(US-404-AC2, scope=range_start)
  test("the unsubscribe page names sender and masked address; a revisit says already unsubscribed", async () => {
    const ws = await h.workspace("UnsubCo");
    await readyToSend(h, ws);
    const l = await capture(ws, {}, { language: "de" });
    const m = await doiOf(l.contact.email);
    const path = doiLinks(m.text).unsubscribe!;
    const page = await (await h.app.request(path)).text();
    assert.match(page, /Keine E-Mails mehr von UnsubCo an v••••@visitor\.example\?/);
    assert.match(page, /datenschutz@kessler\.example/, "contact in the footer");
    await formPost(h, path, { "List-Unsubscribe": "One-Click" });
    assert.match(await (await h.app.request(path)).text(), /Sie sind bereits abgemeldet \(seit /);
  });
  // @relation(US-404-AC2, scope=range_end)

  // @relation(US-235, scope=range_start)
  test("DOI statistics: declined stays declined, confirmed-then-unsubscribed apart, mails counted", async () => {
    const ws = await h.workspace("Stats");
    await readyToSend(h, ws);
    const [a, b, c] = [await capture(ws), await capture(ws), await capture(ws)];
    for (const x of [a, b, c]) await sentRec(ws, x.id);
    await formPost(h, doiLinks((await doiOf(a.contact.email)).text).decline!, { lang: "en" });
    await formPost(h, doiLinks((await doiOf(b.contact.email)).text).confirm!, { lang: "en" });
    await formPost(h, doiLinks((await doiOf(b.contact.email)).text).unsubscribe!, { "List-Unsubscribe": "One-Click" });
    const s = (await h.call("GET", `/api/privacy/doi?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.deepEqual(
      [s.states.declined, s.states.unsubscribed, s.states.pending, s.states.confirmed, s.sent],
      [1, 1, 1, 0, 3],
    );
  });
  // @relation(US-235, scope=range_end)

  // @relation(US-235-AC5, scope=range_start)
  test("visitor error pages give the cause and an action; no token language: Accept-Language", async () => {
    const bad = await h.app.request("/doi/AAAA", { headers: { "accept-language": "de-DE,de;q=0.9" } });
    assert.equal(bad.status, 404);
    const t = await bad.text();
    assert.match(t, /lang="de"/);
    assert.match(t, /Bitte öffnen Sie den Link direkt aus der E-Mail/);
    const ws = await h.workspace("Expire");
    await readyToSend(h, ws);
    const l = await capture(ws, {}, { language: "de" });
    const m = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    await sweepMail(deps(), ws.tenantId, new Date(Date.now() + 15 * 86_400_000));
    const ex = await h.app.request(doiLinks(m.text).confirm!);
    assert.equal(ex.status, 410);
    assert.match(
      await ex.text(),
      /Dieser Link ist am .* abgelaufen\. Ihre Einwilligung wurde nicht bestätigt[\s\S]*Schreiben Sie an datenschutz@kessler\.example/,
    );
  });
  // @relation(US-235-AC5, scope=range_end)

  // @relation(US-119-AC1, scope=range_start)
  test("Verify names a doubled host and a cut-off DKIM value; an existing DMARC policy is kept", async () => {
    const ws = await h.workspace("DnsTraps");
    const dom = `traps-${randomUUID().slice(0, 6)}.example`;
    const add = await h.call("POST", "/api/mail/domain", {
      token: ws.ownerToken,
      body: { domain: `https://www.${dom}/` },
    });
    assert.equal(add.status, 201, add.text);
    const recs = add.json.domain.records;
    assert.equal(add.json.domain.domain, dom, "scheme, www and path stripped");
    const dkim = recs.find((r: any) => r.key === "dkim");
    assert.equal(dkim.host, dkim.name.slice(0, -dom.length - 1));
    assert.deepEqual([recs[1].priority, recs[1].value], [10, "feedback-smtp.eu-central-1.amazonses.com"]);
    assert.equal(recs.find((r: any) => r.key === "dmarc").optional, true);
    publish(recs, ["dkim"]);
    dnsStub.set("txt", `${dkim.name}.${dom}`, [dkim.value]);
    dnsStub.set("txt", `_dmarc.${dom}`, ["v=DMARC1; p=reject; rua=mailto:d@x.example"]);
    const v1 = (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json.checks;
    assert.equal(v1.find((c: any) => c.key === "dkim").reason, "doubled_host");
    assert.equal(v1.find((c: any) => c.key === "dmarc").found, "p=reject");
    dnsStub.set("txt", dkim.name, [dkim.value.slice(0, 255)]);
    const v2 = (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json.checks;
    assert.equal(v2.find((c: any) => c.key === "dkim").reason, "truncated");
  });
  // @relation(US-119-AC1, scope=range_end)

  // @relation(US-235-AC2, scope=range_start)
  test("minor 1 the stored IP is the one the trusted proxy saw, not a client-written X-Forwarded-For", async () => {
    const ws = await h.workspace("Xff");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const m = await doiOf(l.contact.email);
    await sentRec(ws, l.id);
    await formPost(h, doiLinks(m.text).confirm!, { lang: "en" }, "6.6.6.6, 198.51.100.9");
    assert.equal((await rec(ws, l.id)).doi_ip, "198.51.100.9");
  });
  // @relation(US-235-AC2, scope=range_end)

  // @relation(US-235-AC3, US-119, scope=range_start)
  test("minor 7 minor 8 no reminder with an expired link; the daily re-check blocks a lapsed domain", async () => {
    const ws = await h.workspace("Lapse");
    const { records } = await readyToSend(h, ws);
    const l = await capture(ws);
    await doiOf(l.contact.email);
    const r = await sentRec(ws, l.id);
    await h.db.command(sys(ws), (tx) =>
      tx.q("update consent_record set doi_expires_at = now() - interval '1 minute' where id = $1", [r.id]),
    );
    assert.equal(await runDoi(deps(), ws.tenantId, r.id, "doi_reminder"), "skip:expired");
    dnsStub.set("txt", records.find((x) => x.key === "dkim")!.name, []);
    assert.equal(await reverifyDomain(deps(), ws.tenantId, new Date(Date.now() + 2 * 86_400_000)), "failed");
    assert.deepEqual([(await send(ws, l.id)).json.reason], ["domain_unverified"]);
  });
  // @relation(US-235-AC3, US-119, scope=range_end)
});
