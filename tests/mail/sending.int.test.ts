// @relation(US-119, US-343, US-404, US-341, scope=file)
// Tenant sending domain and the anti-abuse sending rules, withdrawal
// , follow-up after confirmed consent, bounce/complaint handling. DNS answers come
// from the stub resolver (tests/helpers/mail-ready.ts).
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness, TEST_HASH_SECRET, TEST_DKIM_KEY } from "../helpers/harness.ts";
import {
  ageWorkspace,
  setPolicy,
  boothConsent,
  confirmDoi,
  dnsStub,
  doiLinks,
  formPost,
  grantPass,
  publish,
  readyToSend,
  verifiedDomain,
} from "../helpers/mail-ready.ts";
import { MemoryMailProvider } from "../../apps/api/src/followup/mail.ts";
import { DEFAULT_CATALOGUE, type Catalogue } from "../../apps/api/src/billing/plans.ts";
import { runDoi } from "../../apps/api/src/mail/doi.ts";

process.env.TRUST_PROXY = "1";
process.env.MAIL_EVENTS_SECRET = "test-mail-events-secret-0123456789";
const catalogue: Catalogue = { ...DEFAULT_CATALOGUE, followUp: { dailyCapPerTenant: 5, perRecipientPer24h: 3 } };
const mail = new MemoryMailProvider();
let h: Harness;
before(async () => {
  h = await harness({ service: { mail, catalogue } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const key = () => randomUUID().replace(/-/g, "");
const email = () => `v-${randomUUID().slice(0, 8)}@visitor.example`;
const deps = () => ({
  db: h.db,
  jobs: h.jobs,
  hashSecret: TEST_HASH_SECRET,
  dkimKey: TEST_DKIM_KEY,
  mail,
  publicUrl: "http://localhost:8787",
  limits: { requirePaidLicence: true, ...catalogue.followUp, newWorkspaceDays: 3 },
});
const rec = async (ws: Ws, leadId: string) =>
  (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select * from consent_record where tenant_id = $1 and lead_id = $2 and purpose = 'marketing_email'", [
        ws.tenantId,
        leadId,
      ]),
    )
  ).rows[0];
async function capture(ws: Ws, over: Record<string, unknown> = {}) {
  const l = h.lead(ws.eventId, {
    contact: { firstName: "Vera", lastName: "Visitor", email: email(), company: "Visitor AG" },
    consent: boothConsent(),
    ...over,
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  return l as typeof l & { contact: { email: string } };
}
const send = (ws: Ws, id: string) =>
  h.call("POST", `/api/leads/${id}/follow-up`, { token: ws.ownerToken, body: { idempotencyKey: key() } });
const mailsTo = (to: string) => mail.sent.filter((m) => m.to === to);

// @relation(US-119, REQ-F-051, scope=range_start)
describe("sending domain", () => {
  // @relation(US-119-AC1, scope=range_start)
  test("the records to publish are shown; Verify names the missing or wrong record, then turns the domain active", async () => {
    const ws = await h.workspace("Domain");
    const domain = `kessler-${randomUUID().slice(0, 6)}.example`;
    const add = await h.call("POST", "/api/mail/domain", {
      token: ws.ownerToken,
      body: { domain: domain.toUpperCase(), fromLocal: "messe" },
    });
    assert.equal(add.status, 201, add.text);
    const d = add.json.domain;
    assert.deepEqual([d.domain, d.fromAddress, d.status], [domain, `messe@${domain}`, "pending"]);
    assert.deepEqual(
      d.records.map((r: any) => [r.key, r.type]),
      [
        ["dkim", "TXT"],
        ["return_path_mx", "MX"],
        ["spf", "TXT"],
        ["dmarc", "TXT"],
      ],
    );
    const dkim = d.records.find((r: any) => r.key === "dkim");
    assert.match(dkim.name, new RegExp(`^lc[0-9a-f]{8}\\._domainkey\\.${domain.replace(/\./g, "\\.")}$`));
    assert.match(dkim.value, /^v=DKIM1; k=rsa; p=[A-Za-z0-9+/=]{300,}$/);
    assert.equal(d.records.find((r: any) => r.key === "spf").name, `bounce.${domain}`);
    assert.ok(!JSON.stringify(add.json).includes("PRIVATE KEY"), "the private key never leaves the server");
    // nothing published: every record is named as missing
    const v0 = (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json;
    assert.equal(v0.active, false);
    assert.deepEqual(
      v0.checks.map((c: any) => [c.key, c.reason]),
      [
        ["dkim", "missing"],
        ["return_path_mx", "missing"],
        ["spf", "missing"],
        ["dmarc", "missing"],
      ],
    );
    // all but DMARC, and a DKIM record with another key
    publish(d.records, ["dmarc", "dkim"]);
    dnsStub.set("txt", dkim.name, ["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwrong"]);
    const v1 = (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json;
    assert.deepEqual(
      v1.checks.filter((c: any) => !c.ok).map((c: any) => [c.key, c.reason, c.name]),
      [
        ["dkim", "mismatch", dkim.name],
        ["dmarc", "missing", `_dmarc.${domain}`],
      ],
    );
    assert.equal(v1.domain.status, "pending");
    // two SPF records are invalid (RFC 7208)
    publish(d.records);
    dnsStub.set("txt", `bounce.${domain}`, ["v=spf1 include:amazonses.com ~all", "v=spf1 -all"]);
    assert.equal(
      (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json.checks.find(
        (c: any) => c.key === "spf",
      ).reason,
      "mismatch",
    );
    // the customer's own stricter DMARC policy is fine; DKIM value split over strings with spaces too
    dnsStub.set("txt", `bounce.${domain}`, []);
    publish(d.records);
    dnsStub.set("txt", `_dmarc.${domain}`, ["v=DMARC1; p=reject; rua=mailto:dmarc@kessler.example"]);
    dnsStub.set("txt", dkim.name, [dkim.value.replace("p=", "p= ").replace(/(.{120})/, "$1 ")]);
    const v2 = (await h.call("POST", "/api/mail/domain/verify", { token: ws.ownerToken })).json;
    assert.equal(v2.active, true, JSON.stringify(v2.checks));
    assert.equal(v2.domain.status, "active");
    assert.ok(v2.domain.verifiedAt);
    const audit = (await h.call("GET", "/api/audit?entity=sending_domain", { token: ws.ownerToken })).json.map(
      (a: any) => a.action,
    );
    assert.ok(audit.includes("mail.domain_verified") && audit.includes("mail.domain_check_failed"), audit.join(","));
    // roles: an event manager cannot set up the domain
    const em = `em-${randomUUID().slice(0, 6)}@d.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: em, role: "event_manager" } });
    assert.equal(
      (await h.call("POST", "/api/mail/domain", { token: await h.login(em, false), body: { domain: "x.example" } }))
        .status,
      403,
    );
    assert.equal(
      (await h.call("POST", "/api/mail/domain", { token: ws.ownerToken, body: { domain: "not a domain" } })).status,
      400,
    );
  });
  // @relation(US-119-AC1, scope=range_end)

  // @relation(US-119-AC2, scope=range_start)
  test("without a verified domain DOI and follow-up sends are blocked with reason domain_unverified", async () => {
    const ws = await h.workspace("Nodomain");
    await setPolicy(h, ws);
    await grantPass(h, ws);
    await ageWorkspace(h, ws);
    const l = await capture(ws);
    // without an active domain no DOI job is queued at capture (bulk writes stay cheap); the sweep names the reason
    assert.equal(await runDoi(deps(), ws.tenantId, (await rec(ws, l.id)).id, "doi"), "block:domain_unverified");
    assert.equal((await rec(ws, l.id)).doi_block, "domain_unverified");
    assert.equal(mailsTo(l.contact.email).length, 0);
    const r = await send(ws, l.id);
    assert.deepEqual([r.status, r.json.reason], [409, "domain_unverified"]);
    assert.equal(
      (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json.blocked,
      "domain_unverified",
    );
    // a pending (unverified) domain blocks too; once verified, the sweep's next run sends the DOI
    await verifiedDomain(h, ws);
    assert.equal(await runDoi(deps(), ws.tenantId, (await rec(ws, l.id)).id, "doi"), "sent");
    const m = mailsTo(l.contact.email)[0]!;
    assert.match(m.from.address, /^messe@nodomain|^messe@kessler-/);
    assert.equal((await rec(ws, l.id)).doi_block, null);
  });
  // @relation(US-119-AC2, scope=range_end)
});
// @relation(US-119, REQ-F-051, scope=range_end)

// @relation(US-343, REQ-F-052, scope=range_start)
describe("sending stays safe for every tenant", () => {
  // @relation(US-343-AC2, scope=range_start)
  test("unpaid and brand-new workspaces get 403 with a reason; no DOI leaves either", async () => {
    const ws = await h.workspace("Unpaid");
    await setPolicy(h, ws);
    await ageWorkspace(h, ws);
    await verifiedDomain(h, ws);
    const l = await capture(ws);
    await h.until(async () => ((await rec(ws, l.id)).doi_block ? true : null));
    assert.equal((await rec(ws, l.id)).doi_block, "no_paid_licence");
    const r = await send(ws, l.id);
    assert.deepEqual([r.status, r.json.reason], [403, "no_paid_licence"]);
    const fresh = await h.workspace("Fresh");
    await setPolicy(h, fresh);
    await grantPass(h, fresh);
    await verifiedDomain(h, fresh);
    const f = await capture(fresh);
    await h.until(async () => ((await rec(fresh, f.id)).doi_block ? true : null));
    assert.equal((await rec(fresh, f.id)).doi_block, "workspace_too_new");
    const r2 = await send(fresh, f.id);
    assert.deepEqual([r2.status, r2.json.reason], [403, "workspace_too_new"]);
    assert.equal(mailsTo(l.contact.email).length + mailsTo(f.contact.email).length, 0);
  });
  // @relation(US-343-AC2, scope=range_end)

  // @relation(US-343-AC1, scope=range_start)
  test("the daily cap per tenant (all mails, DOI included) answers 429 tenant_daily_cap; a capped DOI waits", async () => {
    const ws = await h.workspace("Capped");
    await readyToSend(h, ws);
    const ls = [];
    for (let i = 0; i < 3; i++) ls.push(await capture(ws));
    for (const l of ls) await confirmDoi(h, ws, l.id);
    // cap 5: 3 DOI mails out; 2 follow-ups fit, the third is refused
    assert.equal((await send(ws, ls[0]!.id)).status, 202);
    assert.equal((await send(ws, ls[1]!.id)).status, 202);
    const over = await send(ws, ls[2]!.id);
    assert.deepEqual([over.status, over.json.error, over.json.limit], [429, "tenant_daily_cap", 5]);
    // the next DOI is held back with the reason and retried later (not lost)
    const late = await capture(ws);
    await h.until(async () => ((await rec(ws, late.id)).doi_block === "tenant_daily_cap" ? true : null));
    assert.equal(mailsTo(late.contact.email).length, 0);
    assert.equal((await rec(ws, late.id)).doi_status, "pending");
  });
  // @relation(US-343-AC1, scope=range_end)

  // @relation(US-343-AC3, scope=range_start)
  test("an address on the suppression list gets no mail: no DOI, no follow-up", async () => {
    const ws = await h.workspace("Suppr");
    await readyToSend(h, ws);
    const first = await capture(ws);
    await confirmDoi(h, ws, first.id);
    const m = mailsTo(first.contact.email)[0]!;
    // the visitor unsubscribes from the DOI mail
    const res = await formPost(h, doiLinks(m.text).unsubscribe!, { "List-Unsubscribe": "One-Click" });
    assert.equal(res.status, 200);
    const again = await capture(ws, { contact: { firstName: "Vera", email: first.contact.email } });
    await h.until(async () => ((await rec(ws, again.id)).doi_block === "suppressed" ? true : null));
    assert.equal(mailsTo(first.contact.email).length, 1, "no second DOI");
    assert.deepEqual([(await send(ws, again.id)).json.reason], ["suppressed"]);
  });
  // @relation(US-343-AC3, scope=range_end)

  // @relation(US-343-AC4, US-404-AC1, scope=range_start)
  test("every mail has an unsubscribe link; one click without login withdraws with time, suppresses, blocks sends and queues the CRM consent update", async () => {
    const ws = await h.workspace("Unsub");
    await readyToSend(h, ws);
    const calls: any[] = [];
    (h.fakeCrm(ws.tenantId) as any).updateConsent = async (ref: unknown, c: unknown) => void calls.push({ ref, c });
    const l = await capture(ws, {});
    await h.until(
      async () => (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json?.sync?.status === "synced",
    );
    await confirmDoi(h, ws, l.id);
    assert.equal((await send(ws, l.id)).status, 202);
    const fu = await h.until(() => mailsTo(l.contact.email).find((x) => !/confirm/i.test(x.subject)) ?? null);
    for (const x of mailsTo(l.contact.email)) {
      assert.ok(x.listUnsubscribe, `${x.subject}: List-Unsubscribe header`);
      assert.ok(x.text.includes(x.listUnsubscribe!), `${x.subject}: unsubscribe link in the text`);
    }
    const path = new URL(fu!.listUnsubscribe!).pathname;
    const page = await h.app.request(path);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /lang="en"[\s\S]*Unsubscribe/);
    assert.match(await (await h.app.request(`${path}?lang=de`)).text(), /lang="de"[\s\S]*Abmelden/);
    const one = await formPost(h, path, { "List-Unsubscribe": "One-Click" });
    assert.equal(one.status, 200);
    const r = await rec(ws, l.id);
    assert.ok(r.withdrawn_at, "withdrawn with time");
    assert.deepEqual([(await send(ws, l.id)).json.reason], ["consent_withdrawn"]);
    await h.until(() => calls[0] ?? null);
    assert.deepEqual([calls[0].c.marketingEmail, Boolean(calls[0].c.withdrawnAt)], [false, true]);
    const up = await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query(
              "select change, status from crm_consent_update where lead_id = $1 and change = 'withdrawn' and status <> 'pending'",
              [l.id],
            ),
          )
        ).rows[0] ?? null,
    );
    assert.deepEqual(up, { change: "withdrawn", status: "done" });
  });
  // @relation(US-343-AC4, US-404-AC1, scope=range_end)

  // @relation(US-343, scope=range_start)
  test("a permanent bounce or a complaint suppresses the address; a complaint withdraws the consent", async () => {
    const ws = await h.workspace("Bounce");
    await readyToSend(h, ws);
    const a = await capture(ws);
    const b = await capture(ws);
    await confirmDoi(h, ws, a.id);
    await confirmDoi(h, ws, b.id);
    const msg = async (leadId: string) =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select id from email_message where lead_id = $1 and kind = 'doi'", [leadId]),
        )
      ).rows[0].id as string;
    const secret = process.env.MAIL_EVENTS_SECRET!;
    assert.equal(
      (await h.call("POST", `/mail/events/generic/wrong-secret-wrong-secret-xx`, { body: { events: [] } })).status,
      404,
    );
    // SES -> SNS envelope (Bounce, Permanent) with the message tags
    const sns = (m: Record<string, unknown>) => ({
      Type: "Notification",
      TopicArn: "arn:aws:sns:eu-central-1:1:ses",
      Message: JSON.stringify(m),
    });
    const bounce = await h.call("POST", `/mail/events/ses/${secret}`, {
      body: sns({
        notificationType: "Bounce",
        bounce: { bounceType: "Permanent", feedbackId: "fb-1" },
        mail: { messageId: "ses-1", tags: { lc_tenant: [ws.tenantId], lc_message: [await msg(a.id)] } },
      }),
    });
    assert.deepEqual(bounce.json.results, ["applied"]);
    const dup = await h.call("POST", `/mail/events/ses/${secret}`, {
      body: sns({
        notificationType: "Bounce",
        bounce: { bounceType: "Permanent", feedbackId: "fb-1" },
        mail: { messageId: "ses-1", tags: { lc_tenant: [ws.tenantId], lc_message: [await msg(a.id)] } },
      }),
    });
    assert.deepEqual(dup.json.results, ["duplicate"]);
    assert.deepEqual([(await send(ws, a.id)).json.reason], ["suppressed"]);
    const complaint = await h.call("POST", `/mail/events/generic/${secret}`, {
      body: { events: [{ type: "complaint", tenant: ws.tenantId, message: await msg(b.id), ref: "c-1" }] },
    });
    assert.deepEqual(complaint.json.results, ["applied"]);
    assert.ok((await rec(ws, b.id)).withdrawn_at);
    assert.deepEqual([(await send(ws, b.id)).json.reason], ["consent_withdrawn"]);
    // another tenant's message id does nothing
    const other = await h.workspace("Other");
    assert.deepEqual(
      (
        await h.call("POST", `/mail/events/generic/${secret}`, {
          body: { events: [{ type: "complaint", tenant: other.tenantId, message: await msg(a.id) }] },
        })
      ).json.results,
      ["unknown"],
    );
    const sup = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select reason from suppression where tenant_id = $1 order by reason", [ws.tenantId]),
      )
    ).rows.map((r) => r.reason);
    assert.deepEqual(sup, ["bounced", "complained"]);
  });
  // @relation(US-343, scope=range_end)
});
// @relation(US-343, REQ-F-052, scope=range_end)

// @relation(US-341, REQ-F-050, REQ-F-052, scope=range_start)
describe("follow-up by answer, only after confirmed consent", () => {
  // @relation(US-341-AC1, scope=range_start)
  test("intention 'Drives' preselects the Drives variant in the visitor language", async () => {
    const ws = await h.workspace("Pre");
    await readyToSend(h, ws);
    const template = {
      defaultLanguage: "en",
      fromName: "Kessler Vertrieb",
      variants: [
        {
          key: "drives_de",
          language: "de",
          when: [{ question: "interest", includes: "Drives" }],
          subject: "Antriebe für {{contact.firstName}}",
          body: "Hallo {{contact.firstName}}, die Antriebs-Broschüre.",
        },
        {
          key: "drives_en",
          language: "en",
          when: [{ question: "interest", includes: "Drives" }],
          subject: "Drives for {{contact.firstName}}",
          body: "Hello, the drives brochure.",
        },
        { key: "default_en", language: "en", subject: "Thanks", body: "Thanks." },
        { key: "default_de", language: "de", subject: "Danke", body: "Danke." },
      ],
      attachments: [],
    };
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
          token: ws.ownerToken,
          body: { version: 0, template },
        })
      ).status,
      200,
    );
    const de = await capture(ws, {
      answers: { interest: ["Drives"], followup: "Offer" },
      consent: boothConsent({ language: "de" }),
    });
    await confirmDoi(h, ws, de.id);
    const p = (await h.call("POST", `/api/leads/${de.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.deepEqual([p.allowed, p.variant, p.language], [true, "drives_de", "de"]);
    const en = await capture(ws, { answers: { interest: ["Drives"], followup: "Offer" } });
    await confirmDoi(h, ws, en.id);
    assert.equal(
      (await h.call("POST", `/api/leads/${en.id}/follow-up/preview`, { token: ws.ownerToken })).json.variant,
      "drives_en",
    );
  });
  // @relation(US-341-AC1, scope=range_end)

  // @relation(US-341-AC2, scope=range_start)
  test("consent yes but DOI not confirmed: 409 doi_pending; confirmed: enabled", async () => {
    const ws = await h.workspace("Gate");
    await readyToSend(h, ws);
    const l = await capture(ws);
    const p0 = await send(ws, l.id);
    assert.deepEqual([p0.status, p0.json.reason], [409, "doi_pending"]);
    assert.deepEqual(
      [(await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json.blocked],
      ["doi_pending"],
    );
    const m = await h.until(() => mailsTo(l.contact.email)[0] ?? null);
    await formPost(h, doiLinks(m.text).confirm!, { lang: "en" });
    assert.equal((await send(ws, l.id)).status, 202);
  });
  // @relation(US-341-AC2, scope=range_end)

  // @relation(US-341, scope=range_start)
  test("a fresh event without a saved template previews the default template (lead page and event settings agree)", async () => {
    const ws = await h.workspace("Fresh2");
    const t = (await h.call("GET", `/api/events/${ws.eventId}/follow-up-template`, { token: ws.ownerToken })).json;
    assert.equal(t.template, null);
    assert.deepEqual(
      t.defaultTemplate.variants.map((v: any) => v.key),
      ["default-en", "default-de"],
    );
    const l = await capture(ws, { consent: boothConsent({ language: "de" }) });
    const p = (await h.call("POST", `/api/leads/${l.id}/follow-up/preview`, { token: ws.ownerToken })).json;
    assert.notEqual(p.template, false);
    assert.deepEqual([p.defaultTemplate, p.variant, p.language], [true, "default-de", "de"]);
    assert.match(p.subject, /^Danke für Ihren Besuch auf der Fresh2 Messe$/);
  });
  // @relation(US-341, scope=range_end)
});
// @relation(US-341, REQ-F-050, REQ-F-052, scope=range_end)
