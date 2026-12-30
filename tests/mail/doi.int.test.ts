// Double opt-in. Booth consent (spoken / visitor screen, signature
// optional) -> one DOI mail in the visitor's language from the verified domain, citing the wording
// version, with one confirm and one "no thanks" link -> confirm = evidence (time, IP, language,
// version) -> marketing follow-ups unlock. Reminder at most once, expiry, held DOI for badge leads.
// Mails go through SMTP into Mailpit when MAILPIT_URL is set (docker compose
// --profile mail up -d mailpit), else into memory.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify } from "node:crypto";
import { randomUUID } from "node:crypto";
import { harness, type Harness, TEST_HASH_SECRET, TEST_DKIM_KEY } from "../helpers/harness.ts";
import { boothConsent, doiLinks, formPost, readyToSend } from "../helpers/mail-ready.ts";
import { SmtpProvider, type MailMessage, type MailProvider } from "../../apps/api/src/followup/mail.ts";
import { runDoi, runNotice, sweepMail } from "../../apps/api/src/mail/doi.ts";
import { relaxedBody, relaxedHeader } from "../../apps/api/src/mail/mime.ts";
import { createHash } from "node:crypto";

process.env.TRUST_PROXY = "1";
const MAILPIT = process.env.MAILPIT_URL;
/** records every message; also delivers it to Mailpit when configured */
class Tee implements MailProvider {
  readonly name = MAILPIT ? "smtp" : "memory";
  sent: MailMessage[] = [];
  /** while set, a send is delivered but its answer waits (the job's bookkeeping after the send waits too) */
  hold: Promise<void> | null = null;
  private smtp = MAILPIT ? new SmtpProvider({ host: "127.0.0.1", port: Number(process.env.SMTP_PORT ?? 1025) }) : null;
  async send(m: MailMessage) {
    this.sent.push(m);
    if (this.hold) await this.hold;
    if (this.smtp) return this.smtp.send(m);
    return { providerMessageId: `mem-${this.sent.length}` };
  }
}
const mail = new Tee();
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
const rec = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select * from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'", [
        ws.tenantId,
        leadId,
      ]),
    )
  ).rows[0];
const history = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select change, method, notice_version, language, ip from consent_history where tenant_id = $1 and lead_id = $2 order by id",
        [ws.tenantId, leadId],
      ),
    )
  ).rows;
const mailsTo = (to: string) => mail.sent.filter((m) => m.to === to);
const email = () => `visitor-${randomUUID().slice(0, 8)}@visitor.example`;

async function capture(ws: Ws, over: Record<string, unknown> = {}, consent: Record<string, unknown> = {}) {
  const l = h.lead(ws.eventId, {
    contact: { firstName: "Erika", lastName: "Muster", email: email(), company: "Muster AG" },
    consent: boothConsent(consent),
    ...over,
  });
  const r = await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  assert.equal(r.status, 200, r.text);
  return l as typeof l & { contact: { email?: string } };
}
async function publishV2(ws: Ws) {
  const out: Record<string, string> = {};
  for (const [language, body] of [
    [
      "de",
      "Ja, die Kessler GmbH darf mir Angebote und gelegentlich Neuigkeiten per E-Mail senden. Widerruf jederzeit.",
    ],
    ["en", "Yes, Kessler GmbH may e-mail me offers and occasional news. I can withdraw at any time."],
  ] as const) {
    const r = await h.call("POST", "/api/consent-notices", {
      token: ws.ownerToken,
      body: { purpose: "marketing_email", language, version: "v2", body },
    });
    assert.equal(r.status, 201, r.text);
    out[language] = r.json.id;
  }
  const n = await h.call("POST", "/api/consent-notices", {
    token: ws.ownerToken,
    body: {
      purpose: "capture_notice",
      language: "de",
      version: "n3",
      body: "Wir speichern Ihre Kontaktdaten aus dem Gespräch (Art. 6 Abs. 1 lit. f DSGVO). Widerspruch jederzeit an datenschutz@kessler.example.",
    },
  });
  assert.equal(n.status, 201, n.text);
  return out as { de: string; en: string };
}
const doiMailOf = async (to: string): Promise<MailMessage> =>
  (await h.until(() => mailsTo(to).find((m) => /confirm|bestätigen/i.test(m.subject)) ?? null))!;

// @relation(REQ-F-052, REQ-F-100, REQ-F-101, scope=range_start)
describe("double opt-in", () => {
  // @relation(US-230-AC2, US-117, scope=range_start)
  test("the record stores answer, recorded by, wording version, the language of the text shown, time and method spoken", async () => {
    const ws = await h.workspace("Doirec");
    const v2 = await publishV2(ws);
    // a draft conversation; the consent fields (method, textVersionId) arrive with the device's consent
    // schema, so the payload is written as the device will send it
    const l = h.lead(ws.eventId, { completedAt: undefined, consent: undefined });
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    const setConsent = (c: Record<string, unknown>) =>
      h.db.command(sys(ws), (tx) =>
        tx.q("update lead set consent = $3 where tenant_id = $1 and id = $2", [ws.tenantId, l.id, JSON.stringify(c)]),
      );
    // The device names the German v2 text it showed; a stale language field does not win
    await setConsent(
      boothConsent({
        textVersionId: v2.de,
        noticeVersion: "v2",
        language: "en",
        method: "spoken",
        recordedBy: "someone-else",
      }),
    );
    const r = await rec(ws, l.id);
    assert.deepEqual(
      [r.withdrawn_at, r.method, r.text_version_id, r.notice_version, r.language, r.has_signature, r.at_capture],
      [null, "spoken", v2.de, "v2", "de", false, true],
    );
    // recorded by = the authenticated uploader, never a name the payload claims
    assert.match(r.recorded_by, /^(apikey|user):/);
    assert.ok(r.given_at && r.recorded_at);
    const view = (await h.call("GET", `/api/leads/${l.id}/consent`, { token: ws.ownerToken })).json.marketingEmail;
    assert.deepEqual(
      [view.given, view.method, view.version, view.language, view.textVersionId],
      [true, "spoken", "v2", "de", v2.de],
    );
    assert.equal((await history(ws, l.id))[0].language, "de");
    // a signature is optional extra evidence; the visitor-screen method is kept
    await setConsent(
      boothConsent({
        textVersionId: v2.en,
        noticeVersion: "v2",
        language: "en",
        method: "visitor_screen",
        signature: "M0 0 L1 1",
      }),
    );
    const r2 = await rec(ws, l.id);
    assert.deepEqual([r2.method, r2.language, r2.has_signature], ["visitor_screen", "en", true]);
    // a missing language is never silently "en"
    const l2 = await capture(ws, {}, { noticeVersion: "v2", language: undefined });
    assert.equal((await rec(ws, l2.id)).language, null);
  });
  // @relation(US-230-AC2, US-117, scope=range_end)

  // @relation(US-230-AC3, US-235-AC1, US-233-AC2, scope=range_start)
  test("one DOI mail from the verified domain in the visitor language, citing the version, with one confirm and one no-thanks link and the Art. 14 notice", async () => {
    const ws = await h.workspace("Doisend");
    const { domain, records } = await readyToSend(h, ws);
    await h.call("PUT", "/api/mail/policy", {
      token: ws.ownerToken,
      body: {
        doiTiming: "on_sync",
        doiReminderDays: 3,
        doiExpiryDays: 14,
        noticeMail: false,
        privacyUrl: "https://kessler.example/datenschutz",
      },
    });
    const v2 = await publishV2(ws);
    const l = await capture(ws, {}, { textVersionId: v2.de, noticeVersion: "v2", language: "de" });
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
    // No marketing mail before the DOI click
    const pre = await h.call("POST", `/api/leads/${l.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: randomUUID().replace(/-/g, "") },
    });
    assert.deepEqual([pre.status, pre.json.reason], [409, "doi_pending"]);
    const m = await doiMailOf(l.contact.email!);
    assert.equal(m.from.address, `messe@${domain}`);
    assert.match(m.subject, /^Bitte bestätigen Sie: E-Mails von Doisend$/);
    assert.match(m.text, /Ja, die Kessler GmbH darf mir Angebote/);
    assert.match(m.text, /\(Wortlaut vom \d+\. \S+ \d{4}, Fassung v2\)/); // no brackets inside brackets
    const links = doiLinks(m.text);
    assert.deepEqual([links.confirmCount, links.declineCount], [1, 1]);
    // The Art. 14 notice text and the privacy link are part of the DOI mail
    assert.match(m.text, /Datenschutzhinweis \(Art\. 14 DSGVO, Fassung n3\)/);
    assert.match(m.text, /datenschutz@kessler\.example/);
    assert.match(m.text, /https:\/\/kessler\.example\/datenschutz/);
    assert.ok(m.listUnsubscribe && links.unsubscribe);
    // DKIM d= the tenant domain, verifiable with the published key
    assert.equal(m.dkim?.domain, domain);
    const pub = records.find((x) => x.key === "dkim")!.value.split("p=")[1]!;
    const { buildMime } = await import("../../apps/api/src/followup/mail.ts");
    const raw = buildMime(m);
    const [head, ...bodyParts] = raw.split("\r\n\r\n");
    const lines = head!.split("\r\n");
    const sigLine = lines[0]!;
    const tags = Object.fromEntries(
      sigLine
        .slice("DKIM-Signature: ".length)
        .split("; ")
        .map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
    );
    assert.equal(
      tags.bh,
      createHash("sha256")
        .update(relaxedBody(bodyParts.join("\r\n\r\n")))
        .digest("base64"),
    );
    const signed = (tags.h as string).split(":").map((n) => lines.find((x) => x.toLowerCase().startsWith(`${n}:`))!);
    const data = [...signed.map(relaxedHeader), relaxedHeader(sigLine.replace(/b=[^;]*$/, "b="))].join("\r\n");
    assert.ok(
      createVerify("RSA-SHA256")
        .update(data)
        .verify(createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }), tags.b, "base64"),
      "DKIM signature verifies against the published record",
    );
    // The console view
    const c = (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json.consents.find(
      (x: any) => x.purpose === "marketing_email",
    );
    assert.equal(c.doi_label, "waiting for confirmation");
    // exactly one DOI mail, also when the job runs again
    await runDoi(deps(), ws.tenantId, (await rec(ws, l.id)).id, "doi");
    assert.equal(mailsTo(l.contact.email!).length, 1);
    if (MAILPIT) {
      const found = await h.until(
        async () =>
          (
            await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${l.contact.email}`)}`).then((x) =>
              x.json(),
            )
          ).messages?.[0] ?? null,
      );
      assert.equal(found.From.Address, `messe@${domain}`);
      const hd = await fetch(`${MAILPIT}/api/v1/message/${found.ID}/headers`).then((x) => x.json());
      assert.ok(hd["Dkim-Signature"]?.[0]?.includes(`d=${domain}`), "Mailpit got the DKIM-signed message");
      assert.ok(hd["List-Unsubscribe-Post"]);
    }
  });
  // @relation(US-230-AC3, US-235-AC1, US-233-AC2, scope=range_end)

  // @relation(US-235-AC2, US-341-AC2, scope=range_start)
  test("confirm: consent confirmed with time and IP, history evidence, CRM consent update queued, marketing sends unlock", async () => {
    const ws = await h.workspace("Doiok");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const m = await doiMailOf(l.contact.email!);
    const { confirm } = doiLinks(m.text);
    // GET only shows the page (link scanners do not confirm)
    const page = await h.app.request(`${confirm}?lang=en`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Yes, I confirm/);
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
    const fakeCalls: unknown[] = [];
    (h.fakeCrm(ws.tenantId) as any).updateConsent = async (ref: unknown, c: unknown) => void fakeCalls.push({ ref, c });
    const res = await formPost(h, confirm!, { lang: "en" }, "198.51.100.23");
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Thank you, confirmed/);
    const r = await rec(ws, l.id);
    assert.deepEqual([r.doi_status, r.doi_ip, r.doi_language], ["confirmed", "198.51.100.23", "en"]);
    assert.ok(r.doi_confirmed_at);
    const hist = await history(ws, l.id);
    assert.deepEqual(hist.at(-1), {
      change: "doi_confirmed",
      method: "doi_link",
      notice_version: "default-v1",
      language: "en",
      ip: "198.51.100.23",
    });
    const up = await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select status, change, detail from crm_consent_update where tenant_id = $1 and lead_id = $2", [
              ws.tenantId,
              l.id,
            ]),
          )
        ).rows.find((x) => x.status !== "pending") ?? null,
    );
    assert.equal(up.change, "confirmed");
    // The fake CRM gets the field update once the lead is in the CRM; before it, the next push carries it
    assert.ok(up.status === "done" ? fakeCalls.length === 1 : up.status === "not_applicable", JSON.stringify(up));
    const pv = (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual([pv.allowed, pv.blocked], [true, null]);
    const send = await h.call("POST", `/api/leads/${l.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: randomUUID().replace(/-/g, "") },
    });
    assert.equal(send.status, 202, send.text);
    // a second confirm is harmless
    assert.match(await (await formPost(h, confirm!, { lang: "en" })).text(), /confirmed/);
  });
  // @relation(US-235-AC2, US-341-AC2, scope=range_end)

  // @relation(US-235-AC2, scope=range_start)
  test("a click before the send job recorded the mail still confirms for the address the mail went to", async () => {
    const ws = await h.workspace("Doifast");
    await readyToSend(h, ws);
    let release!: () => void;
    mail.hold = new Promise<void>((r) => (release = r));
    try {
      const l = await capture(ws);
      const m = await doiMailOf(l.contact.email!);
      // the visitor clicks while the send job still waits for the provider's answer
      assert.equal((await rec(ws, l.id)).doi_recipient_hash, null);
      const res = await formPost(h, doiLinks(m.text).confirm!, { lang: "en" }, "198.51.100.24");
      assert.match(await res.text(), /Thank you, confirmed/);
      const r = await rec(ws, l.id);
      assert.equal(r.doi_status, "confirmed");
      assert.ok(r.doi_recipient_hash, "the address hash of the mail is the evidence of the click");
      const hist = await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select recipient_hash from consent_history where tenant_id = $1 and lead_id = $2 and change = 'doi_confirmed'",
          [ws.tenantId, l.id],
        ),
      );
      assert.equal(hist.rows[0]?.recipient_hash, r.doi_recipient_hash);
      const pv = (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json;
      assert.deepEqual([pv.allowed, pv.blocked], [true, null]);
    } finally {
      mail.hold = null;
      release();
    }
  });
  // @relation(US-235-AC2, scope=range_end)

  // @relation(US-235-AC2, scope=range_start)
  test("the CRM consent field is written through the connector hook when the lead is in the CRM", async () => {
    const ws = await h.workspace("Doicrm");
    await readyToSend(h, ws);
    const calls: any[] = [];
    (h.fakeCrm(ws.tenantId) as any).updateConsent = async (ref: unknown, c: unknown) => void calls.push({ ref, c });
    const l = await capture(ws);
    await h.until(
      async () => (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json?.sync?.status === "synced",
    );
    const m = await doiMailOf(l.contact.email!);
    await formPost(h, doiLinks(m.text).confirm!, { lang: "en" });
    await h.until(() => calls[0] ?? null);
    assert.equal(calls[0].c.marketingEmail, true);
    assert.ok(calls[0].c.doiConfirmedAt);
  });
  // @relation(US-235-AC2, scope=range_end)

  // @relation(US-235-AC3, scope=range_start)
  test("no click in 14 days: at most the one configured reminder, then expired and the link stops working", async () => {
    const ws = await h.workspace("Doiexp");
    await readyToSend(h, ws);
    const l = await capture(ws, {}, { language: "de" });
    const m = await doiMailOf(l.contact.email!);
    const r0 = await h.until(async () => ((await rec(ws, l.id)).doi_expires_at ? rec(ws, l.id) : null));
    const day = 86_400_000;
    const sent = new Date(r0.doi_sent_at).getTime();
    assert.equal(Math.round((new Date(r0.doi_expires_at).getTime() - sent) / day), 14);
    // day 1: nothing; day 4: one reminder; day 5 and day 8: still one
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(sent + day))).reminders, 0);
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(sent + 4 * day))).reminders, 1);
    await h.until(async () => ((await rec(ws, l.id)).doi_reminded_at ? true : null));
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(sent + 5 * day))).reminders, 0);
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(sent + 8 * day))).reminders, 0);
    const toVisitor = mailsTo(l.contact.email!);
    assert.equal(toVisitor.length, 2);
    assert.match(toVisitor[1]!.subject, /^Erinnerung: Bitte bestätigen Sie/);
    // The reminder carries the same link (same expiry)
    assert.equal(doiLinks(toVisitor[1]!.text).confirm, doiLinks(m.text).confirm);
    const s = await sweepMail(deps(), ws.tenantId, new Date(sent + 15 * day));
    assert.equal(s.expired, 1);
    const r = await rec(ws, l.id);
    assert.deepEqual([r.doi_status, r.doi_confirmed_at, r.withdrawn_at], ["expired", null, null]);
    assert.equal((await history(ws, l.id)).at(-1).change, "doi_expired");
    const late = await formPost(h, doiLinks(m.text).confirm!, { lang: "de" });
    assert.equal(late.status, 410);
    assert.match(await late.text(), /Link abgelaufen/);
    assert.equal((await rec(ws, l.id)).doi_status, "expired");
    const pv = (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.equal(pv.blocked, "doi_pending");
    // The policy with reminders off sends none
    await h.call("PUT", "/api/mail/policy", {
      token: ws.ownerToken,
      body: {
        doiTiming: "on_sync",
        doiReminderDays: 0,
        doiExpiryDays: 14,
        noticeMail: false,
        privacyUrl: "https://kessler.example/datenschutz",
      },
    });
    const l2 = await capture(ws);
    await doiMailOf(l2.contact.email!);
    const s2 = new Date((await h.until(async () => (await rec(ws, l2.id)).doi_sent_at ?? null)) as string).getTime();
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(s2 + 5 * day))).reminders, 0);
  });
  // @relation(US-235-AC3, scope=range_end)

  // @relation(US-235-AC4, scope=range_start)
  test("a badge lead without an e-mail holds the DOI ('waiting for address'); the address releases it", async () => {
    const ws = await h.workspace("Doiheld");
    await readyToSend(h, ws);
    const l = await capture(ws, {
      source: "badge",
      contact: { firstName: "Badge", lastName: "Only", company: "Messe AG" },
    });
    const r = await rec(ws, l.id);
    assert.deepEqual([r.doi_status, r.doi_block], ["held", "waiting_for_address"]);
    const c = (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json.consents.find(
      (x: any) => x.purpose === "marketing_email",
    );
    assert.equal(c.doi_label, "waiting for address");
    const ov = (await h.call("GET", `/api/privacy/doi?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.equal(ov.states.held, 1);
    assert.deepEqual(
      ov.held.map((x: any) => [x.leadId, x.label]),
      [[l.id, "waiting for address"]],
    );
    const addr = email();
    const upd = await h.call("PUT", `/api/leads/${l.id}`, {
      token: ws.deviceKey,
      body: { ...l, contact: { ...l.contact, email: addr } },
    });
    assert.equal(upd.status, 200, upd.text);
    await doiMailOf(addr);
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
  });
  // @relation(US-235-AC4, scope=range_end)

  // @relation(US-235, scope=range_start)
  test("day-end timing: the DOI waits until 18:00 of the capture day in the event's time zone", async () => {
    const ws = await h.workspace("Doidayend");
    await readyToSend(h, ws);
    await h.call("PUT", "/api/mail/policy", {
      token: ws.ownerToken,
      body: {
        doiTiming: "day_end",
        doiReminderDays: 3,
        doiExpiryDays: 14,
        noticeMail: false,
        privacyUrl: "https://kessler.example/datenschutz",
      },
    });
    const l = await capture(ws);
    const r = await rec(ws, l.id);
    const due = new Date(r.doi_due_at);
    const berlin = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/Berlin",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(due);
    assert.ok(berlin === "18:00" || due.getTime() <= Date.now() + 1000, `due ${due.toISOString()} (${berlin})`);
    if (berlin === "18:00") {
      assert.equal(await runDoi(deps(), ws.tenantId, r.id, "doi"), "not_due");
      assert.equal(mailsTo(l.contact.email!).length, 0);
    }
  });
  // @relation(US-235, scope=range_end)

  // @relation(US-235, scope=range_start)
  test("no thanks: declined, consent withdrawn, address suppressed, no further mail", async () => {
    const ws = await h.workspace("Doino");
    await readyToSend(h, ws);
    const l = await capture(ws, {}, { language: "de" });
    const m = await doiMailOf(l.contact.email!);
    const { decline } = doiLinks(m.text);
    const page = await h.app.request(decline!);
    assert.match(await page.text(), /Nein, keine E-Mails/);
    const res = await formPost(h, decline!, { lang: "de" });
    assert.match(await res.text(), /Wir senden Ihnen keine Werbe-E-Mails\. Ihre Kontaktdaten aus dem Gespräch bleiben/);
    const r = await rec(ws, l.id);
    assert.equal(r.doi_status, "declined");
    assert.ok(r.withdrawn_at);
    assert.equal((await history(ws, l.id)).at(-1).change, "doi_declined");
    assert.equal((await sweepMail(deps(), ws.tenantId, new Date(Date.now() + 5 * 86_400_000))).reminders, 0);
    // The same address in a new conversation gets no DOI (suppressed)
    const l2 = await capture(ws, { contact: { ...l.contact } });
    await new Promise((res2) => setTimeout(res2, 500));
    const r2 = await rec(ws, l2.id);
    assert.equal(await runDoi(deps(), ws.tenantId, r2.id, "doi"), "block:suppressed");
    assert.equal(mailsTo(l.contact.email!).length, 1);
  });
  // @relation(US-235, scope=range_end)

  // @relation(US-235, scope=range_start)
  test("token links: altered, foreign or unknown tokens give one neutral page; GET never changes state", async () => {
    const ws = await h.workspace("Doitok");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const m = await doiMailOf(l.contact.email!);
    const { confirm } = doiLinks(m.text);
    const tok = confirm!.split("/")[2]!;
    // tokens are packed bytes: flip a byte of the record id, the cycle, the expiry and the MAC
    const flip = (i: number) => {
      const b = Buffer.from(tok, "base64url");
      b[i] = b[i]! ^ 1;
      return b.toString("base64url");
    };
    const bad = [
      flip(20),
      flip(33),
      flip(36),
      flip(50),
      `${randomUUID()}.${randomUUID()}.1999999999.${"A".repeat(32)}`,
      "x",
    ];
    for (const b of bad) {
      const r = await formPost(h, `/doi/${b}`, { lang: "en" });
      assert.equal(r.status, 404, b);
      assert.match(await r.text(), /Link not valid|Link ungültig/);
    }
    const res = await h.app.request(confirm!);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.equal((await rec(ws, l.id)).doi_status, "pending");
  });
  // @relation(US-235, scope=range_end)

  // @relation(US-233-AC2, scope=range_start)
  test("a visitor without marketing consent gets one notice mail after completion when the tenant enabled it; each send is logged", async () => {
    const ws = await h.workspace("Notice");
    await readyToSend(h, ws);
    const off = await capture(ws, {}, { marketingEmail: false });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(mailsTo(off.contact.email!).length, 0, "off by default");
    await h.call("PUT", "/api/mail/policy", {
      token: ws.ownerToken,
      body: {
        doiTiming: "on_sync",
        doiReminderDays: 3,
        doiExpiryDays: 14,
        noticeMail: true,
        privacyUrl: "https://kessler.example/datenschutz",
      },
    });
    const l = await capture(ws, {}, { marketingEmail: false, language: "en" });
    const n = await h.until(() => mailsTo(l.contact.email!)[0] ?? null, 20_000);
    assert.match(n.subject, /^Your data at Notice$/);
    assert.match(n.text, /Privacy notice \(Art\. 14 GDPR, version default-v1\)/);
    assert.match(n.text, /https:\/\/kessler\.example\/datenschutz/);
    await h.until(async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select 1 from email_message where tenant_id = $1 and lead_id = $2 and status = 'sent'", [
            ws.tenantId,
            l.id,
          ]),
        )
      ).rowCount
        ? true
        : null,
    );
    assert.equal(await runNotice(deps(), ws.tenantId, l.id), "sent", "idempotent: the job again sends nothing new");
    assert.equal(mailsTo(l.contact.email!).length, 1);
    const logged = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select kind, status from email_message where tenant_id = $1 and lead_id = $2", [ws.tenantId, l.id]),
      )
    ).rows;
    assert.deepEqual(logged, [{ kind: "notice", status: "sent" }]);
    const audit = (await h.call("GET", `/api/audit?entity=lead&entityId=${l.id}`, { token: ws.ownerToken })).json.map(
      (a: any) => a.action,
    );
    assert.ok(audit.includes("mail.sent"), audit.join(","));
    // with consent the notice is in the DOI mail instead
    const withConsent = await capture(ws);
    await doiMailOf(withConsent.contact.email!);
    assert.equal(mailsTo(withConsent.contact.email!).length, 1);
    void sys;
  });
  // @relation(US-233-AC2, scope=range_end)
});
// @relation(REQ-F-052, REQ-F-100, REQ-F-101, scope=range_end)
