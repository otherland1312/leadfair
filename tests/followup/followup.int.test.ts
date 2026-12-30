// @relation(TST-026, REQ-F-050, TST-028, REQ-F-052, scope=file)
// Follow-up e-mail (SPEC-23 MVP): variant + conditional attachment by answer and
// language; no consent -> blocked (preview) and 409 (API); consent re-checked at send
// time; idempotent sends; provider outage retried; attachment validation; ownership rules; delivery
// through SMTP into Mailpit when MAILPIT_URL is set (docker compose --profile mail).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { JOB_EMAIL_SEND } from "../../apps/api/src/followup/routes.ts";
import { MemoryMailProvider, SmtpProvider } from "../../apps/api/src/followup/mail.ts";
import { confirmDoi, readyToSend } from "../helpers/mail-ready.ts";
import { translate, type Key } from "../../apps/console/src/i18n/catalogue.ts";

let h: Harness;
const mail = new MemoryMailProvider();
before(async () => {
  h = await harness({ service: { mail } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n").toString("base64");
const key = () => randomUUID().replace(/-/g, "");
// follow-ups need booth consent (signature optional), the visitor's DOI click, a paid
// licence, an aged workspace and a verified sending domain (tests/helpers/mail-ready.ts)
const signed = (over: Record<string, unknown> = {}) => ({
  marketingEmail: true,
  capturedAt: new Date().toISOString(),
  noticeVersion: "default-v1",
  language: "en",
  signature: "M0 0 L10 10",
  ...over,
});

async function setup(ws: Ws) {
  await readyToSend(h, ws);
  const asset = await h.call("POST", "/api/email-assets", {
    token: ws.ownerToken,
    body: { filename: "Drives brochure.pdf", contentType: "application/pdf", dataBase64: PDF },
  });
  assert.equal(asset.status, 201, asset.text);
  const template = {
    defaultLanguage: "en",
    fromName: "Muster Sales",
    replyTo: ws.ownerEmail,
    variants: [
      {
        key: "drives_en",
        language: "en",
        when: [{ question: "interest", includes: "Drives" }],
        subject: "Your drives offer, {{contact.firstName}}",
        body: "Hello {{contact.firstName}}, here is the drives brochure from {{event.name}}.",
      },
      {
        key: "default_en",
        language: "en",
        subject: "Thanks for visiting, {{contact.firstName}}",
        body: "Hello {{contact.firstName}} {{contact.lastName}}, thanks.",
      },
      {
        key: "default_de",
        language: "de",
        subject: "Danke für Ihren Besuch, {{contact.firstName}}",
        body: "Hallo {{contact.firstName}}, danke für das Gespräch auf der {{event.name}}.",
      },
    ],
    attachments: [{ assetId: asset.json.id, when: [{ question: "interest", includes: "Drives" }] }],
  };
  const put = await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
    token: ws.ownerToken,
    body: { version: 0, template },
  });
  assert.equal(put.status, 200, put.text);
  return { assetId: asset.json.id as string, template };
}
const capture = async (ws: Ws, over: Record<string, unknown>) => {
  const l = h.lead(ws.eventId, {
    contact: {
      firstName: "Max",
      lastName: `M${randomUUID().slice(0, 4)}`,
      email: `max-${randomUUID().slice(0, 6)}@muster.example`,
      company: "Muster AG",
    },
    consent: signed(),
    ...over,
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  if (
    (l.consent as { marketingEmail?: boolean } | undefined)?.marketingEmail &&
    (l.contact as { email?: string }).email
  )
    await confirmDoi(h, ws, l.id);
  return l;
};
const messages = async (ws: Ws, id: string) =>
  (await h.call("GET", `/api/leads/${id}/follow-up`, { token: ws.ownerToken })).json as any[];

// @relation(TST-026, REQ-F-050, scope=range_start)
describe("variant and attachment chosen by answer and language", () => {
  test("interest 'Drives' preselects the drives variant with the brochure; German visitors get the German variant", async () => {
    const ws = await h.workspace("Follow");
    const { assetId } = await setup(ws);
    const drives = await capture(ws, { answers: { interest: ["Drives"], followup: "Offer" } });
    const p1 = (await h.call("POST", `/api/leads/${drives.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual(
      [p1.allowed, p1.variant, p1.language, p1.attachments.map((a: any) => a.id)],
      [true, "drives_en", "en", [assetId]],
    );
    assert.equal(p1.subject, `Your drives offer, Max`);
    const other = await capture(ws, { answers: { interest: ["Sensors"], followup: "Offer" } });
    const p2 = (await h.call("POST", `/api/leads/${other.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual([p2.variant, p2.attachments], ["default_en", []]);
    const de = await capture(ws, {
      answers: { interest: ["Drives"], followup: "Offer" },
      consent: signed({ language: "de" }),
    });
    const p3 = (await h.call("POST", `/api/leads/${de.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual([p3.variant, p3.language], ["default_de", "de"]);
    assert.match(p3.body, /Follow Messe/);
  });

  test("send: one message with the attachment through the provider; a repeated key replays, never a second mail", async () => {
    const ws = await h.workspace("Send");
    await setup(ws);
    const l = await capture(ws, { answers: { interest: ["Drives"], followup: "Offer" } });
    const k = key();
    const before = mail.sent.length;
    const s1 = await h.call("POST", `/api/leads/${l.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: k },
    });
    assert.equal(s1.status, 202, s1.text);
    await h.until(async () => (await messages(ws, l.id))[0]?.status === "sent");
    const s2 = await h.call("POST", `/api/leads/${l.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: k },
    });
    assert.deepEqual([s2.status, s2.json.messageId, s2.json.replayed], [202, s1.json.messageId, true]);
    await new Promise((r) => setTimeout(r, 300));
    const sent = mail.sent.slice(before).filter((m) => m.to === l.contact.email);
    assert.equal(sent.length, 1);
    assert.deepEqual(
      [sent[0]!.subject, sent[0]!.from.name, sent[0]!.replyTo, sent[0]!.attachments.map((a) => a.filename)],
      ["Your drives offer, Max", "Muster Sales", ws.ownerEmail, ["Drives brochure.pdf"]],
    );
    assert.equal(sent[0]!.attachments[0]!.content.subarray(0, 5).toString(), "%PDF-");
    const usage = (await h.call("GET", "/api/billing/usage", { token: ws.ownerToken })).json;
    assert.equal(usage.totals["email.sent"], 1);
  });

  test("abuse brake: at most 3 follow-ups per visitor and 24 h, whatever idempotency keys a client sends", async () => {
    const ws = await h.workspace("Brake");
    await setup(ws);
    const l = await capture(ws, {});
    for (let i = 0; i < 3; i++)
      assert.equal(
        (
          await h.call("POST", `/api/leads/${l.id}/follow-up`, {
            token: ws.ownerToken,
            body: { idempotencyKey: key() },
          })
        ).status,
        202,
      );
    assert.equal(
      (await h.call("POST", `/api/leads/${l.id}/follow-up`, { token: ws.ownerToken, body: { idempotencyKey: key() } }))
        .status,
      429,
    );
  });

  test("a provider outage is retried; the message is sent once it recovers", async () => {
    const ws = await h.workspace("Outage");
    await setup(ws);
    const l = await capture(ws, {});
    mail.failNext = 1;
    assert.equal(
      (await h.call("POST", `/api/leads/${l.id}/follow-up`, { token: ws.ownerToken, body: { idempotencyKey: key() } }))
        .status,
      202,
    );
    await h.until(async () => (await messages(ws, l.id))[0]?.status === "sent", 20_000);
    assert.equal(
      (await messages(ws, l.id))[0].attempts,
      1,
      "one recorded attempt (the failed one was retried by the job runner)",
    );
  });
});
// @relation(TST-026, REQ-F-050, scope=range_end)

// @relation(TST-028, REQ-F-052, scope=range_start)
describe("no consent -> no follow-up", () => {
  // @relation(US-232-AC1, scope=range_start)
  test("without consent the preview says blocked and the API answers 409; nothing is queued", async () => {
    const ws = await h.workspace("NoConsent");
    await setup(ws);
    const l = await capture(ws, {
      consent: { marketingEmail: false, capturedAt: new Date().toISOString(), noticeVersion: "default-v1" },
    });
    const p = (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual([p.allowed, p.blocked], [false, "no_consent"]);
    const r = await h.call("POST", `/api/leads/${l.id}/follow-up`, {
      token: ws.ownerToken,
      body: { idempotencyKey: key() },
    });
    assert.deepEqual([r.status, r.json.reason], [409, "no_consent"]);
    // the console reads "E-mail consent: No" (lead page; contract 1.2)
    const detail = (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json;
    assert.equal(detail.emailConsent, "no");
    assert.equal(translate("en", `lead.emailConsent.${detail.emailConsent}` as Key), "E-mail consent: No");
    const noField = await capture(ws, { consent: undefined });
    assert.equal(
      (
        await h.call("POST", `/api/leads/${noField.id}/follow-up`, {
          token: ws.ownerToken,
          body: { idempotencyKey: key() },
        })
      ).status,
      409,
      "no consent object at all",
    );
    const noMail = await capture(ws, { contact: { lastName: "NoMail" } });
    assert.equal(
      (
        await h.call("POST", `/api/leads/${noMail.id}/follow-up`, {
          token: ws.ownerToken,
          body: { idempotencyKey: key() },
        })
      ).json.reason,
      "no_email",
    );
    assert.deepEqual(await messages(ws, l.id), []);
  });
  // @relation(US-232-AC1, scope=range_end)

  test("consent withdrawn after queueing: the job re-checks and does not send", async () => {
    const ws = await h.workspace("Withdrawn");
    await setup(ws);
    const l = await capture(ws, { completedAt: undefined });
    // withdraw (device edit of the consent), then a message queued earlier reaches the job
    await h.call("PUT", `/api/leads/${l.id}`, {
      token: ws.deviceKey,
      body: { ...l, consent: { ...l.consent, marketingEmail: false } },
    });
    const rec = await h.db.read(ws.tenantId, (q) =>
      q.query("select withdrawn_at from consent_record where lead_id = $1 and purpose = 'marketing_email'", [l.id]),
    );
    assert.ok(rec.rows[0].withdrawn_at, "consent record shows the withdrawal");
    const id = await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
      const m = (
        await tx.q(
          "insert into email_message (tenant_id, lead_id, event_id, template_version, variant, language, recipient_hash, subject, body, status, idempotency_key, created_by) values ($1, $2, $3, 1, 'default_en', 'en', $4, 's', 'b', 'queued', $5, 'test') returning id",
          [ws.tenantId, l.id, ws.eventId, "0".repeat(64), key()],
        )
      ).rows[0].id;
      await h.jobs.enqueue(tx.client, JOB_EMAIL_SEND, { tenantId: ws.tenantId, messageId: m });
      return m as string;
    });
    const before = mail.sent.length;
    await h.until(async () => (await messages(ws, l.id)).find((m) => m.id === id)?.status === "failed");
    assert.match((await messages(ws, l.id)).find((m) => m.id === id).error, /blocked at send time: consent_withdrawn/);
    assert.equal(mail.sent.length, before);
  });

  test("ownership and roles: booth staff send for their own leads only; viewers cannot send", async () => {
    const ws = await h.workspace("Roles");
    await setup(ws);
    const staff = `s-${randomUUID().slice(0, 6)}@roles.test`;
    const viewer = `v-${randomUUID().slice(0, 6)}@roles.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
    });
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: viewer, role: "viewer", eventScopes: [ws.eventId] },
    });
    const S = await h.login(staff, false);
    const V = await h.login(viewer, false);
    const mine = h.lead(ws.eventId, {
      contact: { firstName: "Own", lastName: "Lead", email: `own-${randomUUID().slice(0, 6)}@x.example` },
      consent: signed(),
    });
    assert.equal((await h.call("PUT", `/api/leads/${mine.id}`, { token: S, body: mine })).status, 200);
    await confirmDoi(h, ws, mine.id);
    const theirs = await capture(ws, {});
    assert.equal(
      (await h.call("POST", `/api/leads/${mine.id}/follow-up`, { token: S, body: { idempotencyKey: key() } })).status,
      202,
    );
    assert.equal(
      (await h.call("POST", `/api/leads/${theirs.id}/follow-up`, { token: S, body: { idempotencyKey: key() } })).status,
      403,
    );
    assert.equal((await h.call("POST", `/api/leads/${mine.id}/follow-up/preview`, { token: V })).status, 403);
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
          token: S,
          body: { version: 1, template: {} },
        })
      ).status,
      403,
    );
  });

  test("templates and attachments are validated", async () => {
    const ws = await h.workspace("Valid");
    const bad = await h.call("POST", "/api/email-assets", {
      token: ws.ownerToken,
      body: {
        filename: "x.pdf",
        contentType: "application/pdf",
        dataBase64: Buffer.from("<html>not a pdf</html>").toString("base64"),
      },
    });
    assert.equal(bad.status, 400);
    const big = await h.call("POST", "/api/email-assets", {
      token: ws.ownerToken,
      body: {
        filename: "big.pdf",
        contentType: "application/pdf",
        dataBase64: Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(2 * 1024 * 1024)]).toString("base64"),
      },
    });
    assert.ok([400, 413].includes(big.status), `oversized: ${big.status}`);
    const t = (variants: unknown[]) =>
      h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
        token: ws.ownerToken,
        body: { version: 0, template: { defaultLanguage: "en", fromName: "X", variants } },
      });
    assert.equal(
      (await t([{ key: "a", language: "en", subject: "Hi\r\nBcc: x@evil.example", body: "b" }])).status,
      400,
      "no header injection through the subject",
    );
    assert.equal(
      (await t([{ key: "a", language: "de", subject: "s", body: "b" }])).status,
      400,
      "a fallback in the default language is required",
    );
    assert.equal(
      (
        await t([
          { key: "a", language: "en", subject: "s", body: "b" },
          { key: "b", language: "en", when: [{ question: "nope", equals: "x" }], subject: "s", body: "b" },
        ])
      ).status,
      422,
      "conditions must name the event's questions",
    );
    assert.equal((await t([{ key: "a", language: "en", subject: "s", body: "b" }])).status, 200);
    assert.equal((await t([{ key: "a", language: "en", subject: "s2", body: "b" }])).status, 409, "stale version");
  });
});
// @relation(TST-028, REQ-F-052, scope=range_end)

describe("SPEC-23 delivery through SMTP (Mailpit)", () => {
  const api = process.env.MAILPIT_URL;
  test(
    "the SMTP provider delivers a MIME message with the attachment to the local catcher",
    { skip: api ? false : "MAILPIT_URL not set (docker compose --profile mail up -d mailpit)" },
    async () => {
      const smtp = new SmtpProvider({ host: "127.0.0.1", port: Number(process.env.SMTP_PORT ?? 1025) });
      const to = `mailpit-${randomUUID().slice(0, 8)}@visitor.example`;
      await smtp.send({
        from: { name: "Müller Vertrieb", address: "followup@leadfair.local" },
        to,
        subject: "Danke für Ihren Besuch – Grüße",
        text: "Hallo,\n.\nerste Zeile mit Punkt oben.",
        attachments: [
          { filename: "Broschüre.pdf", contentType: "application/pdf", content: Buffer.from(PDF, "base64") },
        ],
        messageId: `${randomUUID()}@leadfair`,
      });
      const found = await h.until(async () => {
        const r = await fetch(`${api}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`).then((x) => x.json());
        return r.messages?.[0] ?? null;
      });
      assert.equal(found.Subject, "Danke für Ihren Besuch – Grüße");
      assert.equal(found.From.Name, "Müller Vertrieb");
      assert.equal(found.Attachments, 1);
      const full = await fetch(`${api}/api/v1/message/${found.ID}`).then((x) => x.json());
      assert.match(full.Text, /^Hallo,\n\.\nerste Zeile/);
      assert.equal(full.Attachments[0].ContentType, "application/pdf");
    },
  );
});
