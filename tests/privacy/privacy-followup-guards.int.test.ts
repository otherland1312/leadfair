// Privacy and follow-up guards: CRM erasure of shared records, DSAR, retention, the trial allowance and the
// follow-up e-mail rules; every test names its REQ/TST id. Catalogue: a trial allowance of 2 CRM pushes per tenant.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness, TEST_HASH_SECRET, TEST_DKIM_KEY } from "../helpers/harness.ts";
import { tenantHashKey } from "../../apps/api/src/repo.ts";
import { subjectHash } from "../../apps/api/src/privacy/erasure.ts";
import { ageWorkspace, confirmDoi, setPolicy, verifiedDomain } from "../helpers/mail-ready.ts";
import { DEFAULT_CATALOGUE, type Catalogue } from "../../apps/api/src/billing/plans.ts";
import { crmLicenceGate } from "../../apps/api/src/billing/entitlements.ts";
import { MailProviderError, type MailMessage, type MailProvider } from "../../apps/api/src/followup/mail.ts";
import { PII_PLAN } from "../../apps/api/src/privacy/pii.ts";

class TestMail implements MailProvider {
  readonly name = "test";
  sent: MailMessage[] = [];
  reject: ((m: MailMessage) => Error) | null = null;
  async send(m: MailMessage) {
    if (this.reject) throw this.reject(m);
    this.sent.push(m);
    return { providerMessageId: `t-${this.sent.length}` };
  }
}
const catalogue: Catalogue = {
  ...DEFAULT_CATALOGUE,
  trialCrmLeads: 2,
  followUp: { dailyCapPerTenant: 6, perRecipientPer24h: 3 },
};
const mail = new TestMail();
let h: Harness;
before(async () => {
  h = await harness({ licence: crmLicenceGate(catalogue), service: { catalogue, mail } });
});
after(() => h?.stop());

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const syncOf = async (ws: Ws, id: string) =>
  ((await h.call("GET", `/api/leads/${id}`, { token: ws.ownerToken })).json as any).sync;
const key = () => randomUUID().replace(/-/g, "");
const verification = { method: "email_reply", reference: "reply from the subject's address, ticket 17" };
/** a paid event pass for the workspace's demo event (follow-ups need one) */
const paid = (ws: Ws) =>
  h.db.command(sys(ws), (tx) =>
    tx.q(
      "insert into licence (tenant_id, kind, plan_key, status, event_id, staff_limit, device_limit, grace_days, amount_cents, currency, created_by, activated_at, valid_from, valid_until) values ($1, 'event_pass', 'event_s', 'active', $2, 5, 5, 14, 49000, 'eur', 'test', now(), now(), now() + interval '20 days')",
      [ws.tenantId, ws.eventId],
    ),
  );
// the DOI click, an aged workspace and a verified domain come on top (tests/helpers/mail-ready.ts)
const ready = async (ws: Ws) => {
  await ageWorkspace(h, ws);
  await setPolicy(h, ws);
  await verifiedDomain(h, ws);
};
const signed = () => ({
  marketingEmail: true,
  capturedAt: new Date().toISOString(),
  noticeVersion: "default-v1",
  language: "en",
  signature: "M0 0 L10 10",
});
async function template(ws: Ws, over: Record<string, unknown> = {}) {
  const t = {
    defaultLanguage: "en",
    fromName: "Muster Sales",
    replyTo: ws.ownerEmail,
    variants: [
      {
        key: "default",
        language: "en",
        subject: "Thanks {{contact.firstName}}",
        body: "Hello {{contact.firstName}}, thanks for visiting.",
      },
    ],
    ...over,
  };
  return h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
    token: ws.ownerToken,
    body: { version: 0, template: t },
  });
}
const capture = async (ws: Ws, over: Record<string, unknown> = {}, token = ws.deviceKey) => {
  const l = h.lead(ws.eventId, {
    contact: {
      firstName: "Vera",
      lastName: `V${randomUUID().slice(0, 4)}`,
      email: `vera-${randomUUID().slice(0, 6)}@visitor.test`,
      company: "Visitor AG",
    },
    consent: signed(),
    ...over,
  });
  const r = await h.call("PUT", `/api/leads/${l.id}`, { token, body: l });
  assert.equal(r.status, 200, r.text);
  return l;
};
const send = (ws: Ws, id: string) =>
  h.call("POST", `/api/leads/${id}/follow-up`, { token: ws.ownerToken, body: { idempotencyKey: key() } });

// @relation(REQ-F-102, TST-047, scope=range_start)
describe("CRM erasure of shared records", () => {
  for (const mode of ["together", "one after the other"] as const) {
    // @relation(REQ-F-102, scope=range_start)
    test(`a record leadfair created and two reports share is deleted when the last report is erased (${mode})`, async () => {
      const ws = await h.workspace(`B1${mode === "together" ? "T" : "S"}`);
      await paid(ws);
      const crm = await h.connectHubSpot(ws, { externalIdProperty: true });
      const tag = randomUUID().slice(0, 6);
      const contact = {
        firstName: "Ann",
        lastName: `Twice${tag}`,
        email: `ann.${tag}@b1.test`,
        company: `Twice${tag} AG`,
      };
      const a = h.lead(ws.eventId, { contact });
      await h.call("PUT", `/api/leads/${a.id}`, { token: ws.deviceKey, body: a });
      await h.until(async () => (await syncOf(ws, a.id)).status === "synced");
      const b = h.lead(ws.eventId, { contact: { ...contact, jobTitle: "CTO" } });
      await h.call("PUT", `/api/leads/${b.id}`, { token: ws.deviceKey, body: b });
      await h.until(async () => (await syncOf(ws, b.id)).status === "synced");
      const crmId = (await syncOf(ws, a.id)).crmId;
      assert.equal((await syncOf(ws, b.id)).crmId, crmId, "both reports point at one HubSpot contact");
      const erase = (ids: string[]) =>
        h.call("POST", "/api/privacy/dsar", {
          token: ws.ownerToken,
          body: { kind: "erasure", leadIds: ids, confirm: "ERASE", subject: { email: contact.email }, verification },
        });
      if (mode === "together") assert.equal((await erase([a.id, b.id])).status, 200);
      else {
        const first = await erase([a.id]);
        // report a's own activity note is queued; the shared contact is not (deferred)
        assert.equal(
          first.json.crm.queued,
          1,
          "only the report's own activity, the other report still uses the record",
        );
        const rows1 = (await h.call("GET", "/api/privacy/crm-erasures", { token: ws.ownerToken })).json as any[];
        assert.equal(rows1.find((x) => x.recordId === crmId)?.status, "deferred");
        assert.equal((await erase([b.id])).status, 200);
      }
      await h.until(async () => crm.sim.gdprDeleted.includes(crmId), 15_000);
      const rows = (await h.call("GET", "/api/privacy/crm-erasures", { token: ws.ownerToken })).json as any[];
      const row = rows.find((x) => x.recordId === crmId);
      assert.equal(row.status, "done", JSON.stringify(rows));
    });
    // @relation(REQ-F-102, scope=range_end)
  }
});
// @relation(REQ-F-102, TST-047, scope=range_end)

// @relation(REQ-F-102, scope=range_start)
describe("DSAR", () => {
  // @relation(REQ-F-102, scope=range_start)
  test("the access export holds the card image, conflict history, review proposals, sync messages, consent notice texts; every subject table has an export section", async () => {
    const ws = await h.workspace("Export");
    const png =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const l = await capture(ws, { cardImage: png, ocrText: "Vera Visitor +49 511 1234" });
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "insert into conflict_log (tenant_id, entity, entity_id, field, losing_value, losing_hlc, winning_hlc, side, device_id) values ($1, 'lead', $2, 'notes', '\"older note\"', '1', '2', 'overwritten', 'd1')",
        [ws.tenantId, l.id],
      ),
    );
    const r = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", leadIds: [l.id], subject: { email: l.contact.email }, verification },
    });
    assert.equal(r.status, 200, r.text);
    const x = r.json;
    assert.equal(x.leads[0].cardImage, png);
    assert.match(x.leads[0].ocrText, /1234/);
    assert.ok(x.conflictHistory.some((c: any) => /older note/.test(JSON.stringify(c.losing_value))));
    assert.ok(
      x.consentNotices.some((n: any) => n.purpose === "marketing_email" && n.body.length > 20),
      "the notice text the visitor agreed to",
    );
    for (const k of ["reviewItems", "syncMessages", "matchKeys", "crmErasures", "suppression"])
      assert.ok(k in x, `section ${k}`);
    // completeness by construction: the PII inventory names an export section for every subject table
    for (const [t, v] of Object.entries(PII_PLAN))
      if (v.class === "subject") assert.ok(v.export && v.export in x, `${t}: export section ${v.export} missing`);
  });
  // @relation(REQ-F-102, scope=range_end)

  // @relation(REQ-F-102, scope=range_start)
  test("a DSAR is bound to one subject, needs a verification record, stores its lead ids and is rate-limited", async () => {
    const ws = await h.workspace("Bound");
    const p0 = await capture(ws);
    const p1 = await capture(ws);
    const mixed = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: { kind: "access", leadIds: [p0.id, p1.id], subject: { email: p0.contact.email }, verification },
    });
    assert.deepEqual([mixed.status, mixed.json.error], [422, "lead_not_of_subject"], mixed.text);
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: ws.ownerToken,
          body: { kind: "access", leadIds: [p0.id], subject: { email: p0.contact.email } },
        })
      ).status,
      400,
      "verification is required",
    );
    // an admin can add a lead that does not match by its identifiers, explicitly and on record
    const ok = await h.call("POST", "/api/privacy/dsar", {
      token: ws.ownerToken,
      body: {
        kind: "access",
        leadIds: [p0.id, p1.id],
        subject: { email: p0.contact.email },
        confirmedUnmatched: [p1.id],
        verification,
      },
    });
    assert.equal(ok.status, 200, ok.text);
    const row = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select lead_ids, verification from dsar_request where id = $1", [ok.json.requestId]),
      )
    ).rows[0];
    assert.deepEqual([...row.lead_ids].sort(), [p0.id, p1.id].sort());
    assert.equal(row.verification.method, "email_reply");
    const audit = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select diff as data from audit_log where action = 'privacy.dsar_access' and entity_id = $1", [
          ok.json.requestId,
        ]),
      )
    ).rows[0];
    assert.deepEqual([...audit.data.leadIds].sort(), [p0.id, p1.id].sort());
    let limited = false;
    for (let i = 0; i < 25 && !limited; i++)
      limited =
        (
          await h.call("POST", "/api/privacy/dsar", {
            token: ws.ownerToken,
            body: { kind: "access", leadIds: [p0.id], subject: { email: p0.contact.email }, verification },
          })
        ).status === 429;
    assert.ok(limited, "access exports are rate-limited per workspace");
  });
  // @relation(REQ-F-102, scope=range_end)
});
// @relation(REQ-F-102, scope=range_end)

// @relation(REQ-F-103, scope=range_start)
describe("retention", () => {
  // @relation(REQ-F-103, scope=range_start)
  test("leads that only wait (no CRM, no pass) are erased after the period; leads in flight are reported, not erased", async () => {
    const ws = await h.workspace("RetCo");
    // trial (2) used up by two fresh leads; the third and the old ones wait for a pass forever
    await capture(ws);
    await capture(ws);
    const old = await capture(ws, { capturedAt: new Date(Date.now() - 400 * 86_400_000).toISOString() });
    await h.until(async () => /event pass|trial/.test((await syncOf(ws, old.id)).waiting ?? ""));
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/retention", {
          token: ws.ownerToken,
          body: {
            cardImagesDays: 90,
            unqualifiedLeadsDays: 365,
            qualifiedScoreMin: 40,
            allLeadsDays: 30,
            followUpCopiesDays: 365,
            operationalDays: 90,
          },
        })
      ).status,
      200,
    );
    // a shortening takes effect after the cool-off; the test ends the cool-off in the database
    await h.db.command(sys(ws), (tx) =>
      tx.q("update retention_policy set pending_effective_at = now() - interval '1 minute' where tenant_id = $1", [
        ws.tenantId,
      ]),
    );
    const r = await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken });
    assert.equal(r.status, 200, r.text);
    assert.ok(r.json.leadsErased >= 1, r.text);
    assert.ok(
      (await h.db.read(ws.tenantId, (q) => q.query("select erased_at from lead where id = $1", [old.id]))).rows[0]
        .erased_at,
    );
    assert.equal(typeof r.json.leadsHeld, "number", "held (in-flight) leads are reported");
  });
  // @relation(REQ-F-103, scope=range_end)

  // @relation(REQ-F-103, scope=range_start)
  test("retention floors hold and a shortening waits 7 days (cool-off) before any sweep uses it", async () => {
    const ws = await h.workspace("FloorCo");
    const base = {
      cardImagesDays: 90,
      unqualifiedLeadsDays: 365,
      qualifiedScoreMin: 40,
      allLeadsDays: null,
      followUpCopiesDays: 365,
      operationalDays: 90,
    };
    for (const bad of [{ unqualifiedLeadsDays: 1 }, { qualifiedScoreMin: 100 }, { followUpCopiesDays: 1 }]) {
      assert.equal(
        (await h.call("PUT", "/api/privacy/retention", { token: ws.ownerToken, body: { ...base, ...bad } })).status,
        400,
        JSON.stringify(bad),
      );
    }
    const l = await capture(ws, {
      capturedAt: new Date(Date.now() - 40 * 86_400_000).toISOString(),
      answers: { interest: ["Sensors"], followup: "Offer", timeline: "> 12 months", budget: false },
    });
    const put = await h.call("PUT", "/api/privacy/retention", {
      token: ws.ownerToken,
      body: { ...base, unqualifiedLeadsDays: 30 },
    });
    assert.equal(put.status, 200, put.text);
    assert.ok(put.json.pending?.effectiveAt, "the shortening is pending");
    const now = await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken });
    assert.equal(now.json.leadsErased, 0, "not before the cool-off");
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select erased_at from lead where id = $1", [l.id]))).rows[0]
        .erased_at,
      null,
    );
    const g = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json;
    assert.equal(g.rules.unqualifiedLeadsDays, 365);
    assert.equal(g.pending.rules.unqualifiedLeadsDays, 30);
  });
  // @relation(REQ-F-103, scope=range_end)
});
// @relation(REQ-F-103, scope=range_end)

describe("trial allowance per tenant (ADR-017)", () => {
  test("ADR-017 the free CRM allowance counts per tenant, not per event: new events give no new free pushes", async () => {
    const ws = await h.workspace("TrialCo");
    const ev2 = (
      await h.call("POST", "/api/events", {
        token: ws.ownerToken,
        body: {
          slug: "second",
          name: "Second",
          questionnaire: { id: "q", title: "Q", questions: [{ id: "n", label: "N", type: "text" }] },
        },
      })
    ).json;
    const leads: ReturnType<Harness["lead"]>[] = [];
    for (const ev of [ws.eventId, ev2.id, ws.eventId, ev2.id]) {
      const l = h.lead(ev, {
        contact: { lastName: `T${leads.length}`, email: `t${leads.length}-${randomUUID().slice(0, 6)}@trial.test` },
      });
      assert.equal(
        (
          await h.call("PUT", `/api/leads/${l.id}`, {
            token: ws.deviceKey,
            body: { ...l, answers: ev === ws.eventId ? l.answers : {} },
          })
        ).status,
        200,
      );
      leads.push(l);
    }
    // two pushes use the tenant's free allowance, two wait; wait for both sides (the synced ones may finish later)
    const state = async () =>
      (await Promise.all(leads.map((l) => syncOf(ws, l.id)))).map((s) =>
        s.status === "synced" ? "synced" : s.status === "pending" && s.waiting ? "waiting" : "other",
      );
    await h.until(async () => (await state()).filter((x) => x !== "other").length === 4);
    assert.deepEqual((await state()).sort(), ["synced", "synced", "waiting", "waiting"]);
  });
});

// @relation(REQ-F-050, REQ-F-052, scope=range_start)
describe("follow-up e-mail", () => {
  // @relation(REQ-F-052, US-343-AC2, scope=range_start)
  test("only consent captured in the booth app with a known notice version allows a follow-up, and only under a paid licence (signature optional, DOI click required)", async () => {
    const ws = await h.workspace("ConsentCo");
    assert.equal((await template(ws)).status, 200);
    await ready(ws);
    const good = await capture(ws);
    const noPass = await send(ws, good.id);
    // 403 with the reason
    assert.deepEqual([noPass.status, noPass.json.reason], [403, "no_paid_licence"], noPass.text);
    await paid(ws);
    // the DOI job retries via the sweep; here the test sends it at once
    const { runDoi } = await import("../../apps/api/src/mail/doi.ts");
    const recId = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id from consent_record where lead_id = $1 and purpose = 'marketing_email'", [good.id]),
      )
    ).rows[0].id;
    await runDoi(
      {
        db: h.db,
        jobs: h.jobs,
        hashSecret: TEST_HASH_SECRET,
        dkimKey: TEST_DKIM_KEY,
        mail,
        publicUrl: "http://localhost",
        limits: { requirePaidLicence: true, ...catalogue.followUp, newWorkspaceDays: 3 },
      },
      ws.tenantId,
      recId,
      "doi",
    );
    assert.deepEqual([(await send(ws, good.id)).json.reason], ["doi_pending"]);
    await confirmDoi(h, ws, good.id);
    assert.equal((await send(ws, good.id)).status, 202);
    const noSig = await capture(ws, { consent: { ...signed(), signature: undefined } });
    await confirmDoi(h, ws, noSig.id);
    assert.equal((await send(ws, noSig.id)).status, 202, "the signature is optional");
    const badNotice = await capture(ws, { consent: { ...signed(), noticeVersion: "made-up-9" } });
    assert.deepEqual([(await send(ws, badNotice.id)).json.reason], ["unknown_notice"]);
    // consent added by a later edit of a completed lead is not booth consent
    const later = await capture(ws, { consent: undefined });
    assert.equal(
      (await h.call("PUT", `/api/leads/${later.id}`, { token: ws.deviceKey, body: { ...later, consent: signed() } }))
        .status,
      200,
    );
    assert.deepEqual([(await send(ws, later.id)).json.reason], ["consent_not_at_capture"]);
  });
  // @relation(REQ-F-052, US-343-AC2, scope=range_end)

  // @relation(US-343-AC3, US-343-AC4, REQ-F-052, scope=range_start)
  test("every mail carries a one-click unsubscribe (RFC 8058); using it suppresses the address and withdraws the consent", async () => {
    const ws = await h.workspace("UnsubCo");
    await paid(ws);
    await ready(ws);
    assert.equal((await template(ws)).status, 200);
    const l = await capture(ws);
    await confirmDoi(h, ws, l.id);
    const before = mail.sent.length;
    assert.equal((await send(ws, l.id)).status, 202);
    await h.until(async () => mail.sent.length > before);
    const m = mail.sent.at(-1)!;
    const url = m.listUnsubscribe!;
    assert.match(url, /^https?:\/\/[^/]+\/u\/[A-Za-z0-9._-]+$/);
    assert.ok(m.text.includes(url), "the footer link cannot be removed by a template");
    assert.ok(!url.includes(l.id) && !url.includes(l.contact.email!), "no lead id or address in the link");
    const path = new URL(url).pathname;
    assert.equal((await h.app.request(path)).status, 200, "GET shows a confirmation page");
    assert.equal(
      (await h.app.request(`${path.slice(0, -4)}xxxx`, { method: "POST" })).status,
      404,
      "a forged token does nothing",
    );
    const one = await h.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    assert.equal(one.status, 200);
    const again = await send(ws, l.id);
    assert.deepEqual([again.status, again.json.reason], [409, "consent_withdrawn"]);
    const other = await capture(ws, { contact: { ...l.contact } });
    assert.deepEqual(
      [(await send(ws, other.id)).json.reason],
      ["suppressed"],
      "every lead of that address is suppressed",
    );
  });
  // @relation(US-343-AC3, US-343-AC4, REQ-F-052, scope=range_end)

  // @relation(US-343-AC1, REQ-F-052, scope=range_start)
  test("the per-visitor cap (3 per 24 h) is atomic and counts the address, the per-tenant daily cap holds", async () => {
    const ws = await h.workspace("CapCo");
    await paid(ws);
    await ready(ws);
    assert.equal((await template(ws)).status, 200);
    const l = await capture(ws);
    await confirmDoi(h, ws, l.id);
    const rs = await Promise.all(Array.from({ length: 10 }, () => send(ws, l.id)));
    assert.equal(rs.filter((r) => r.status === 202).length, 3, rs.map((r) => r.status).join(","));
    // the twin's DOI is the same address: its consent is confirmed by hand here
    const twin = await capture(ws, { contact: { ...l.contact } });
    // a confirmation counts for its address (the hash of the DOI mail)
    await h.db.command(sys(ws), (tx) =>
      tx.q(
        "update consent_record set doi_status = 'confirmed', doi_recipient_hash = (select doi_recipient_hash from consent_record where lead_id = $2 and purpose = 'marketing_email') where lead_id = $1 and purpose = 'marketing_email'",
        [twin.id, l.id],
      ),
    );
    assert.equal((await send(ws, twin.id)).status, 429, "the same address captured again does not reset the cap");
    // tenant cap 6 per day counts every mail (DOI + follow-ups): 1 DOI + 3 follow-ups so far
    const all = async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query(
            "select count(*)::int as n from email_message where tenant_id = $1 and status in ('queued', 'sending', 'sent')",
            [ws.tenantId],
          ),
        )
      ).rows[0].n as number;
    let over: Awaited<ReturnType<typeof send>> | null = null;
    for (let i = 0; i < 6 && !over; i++) {
      const v = await capture(ws);
      // confirmed for this address (its DOI may be held back by the very cap under test)
      const hash = subjectHash(tenantHashKey(TEST_HASH_SECRET, ws.tenantId), "email", v.contact.email!);
      await h.db.command(sys(ws), (tx) =>
        tx.q(
          "update consent_record set doi_status = 'confirmed', doi_recipient_hash = $2 where lead_id = $1 and purpose = 'marketing_email'",
          [v.id, hash],
        ),
      );
      const r = await send(ws, v.id);
      if (r.status === 429) over = r;
      else assert.equal(r.status, 202, r.text);
    }
    assert.deepEqual([over?.status, over?.json.error], [429, "tenant_daily_cap"]);
    assert.ok((await all()) <= 6, "never more than the cap");
  });
  // @relation(US-343-AC1, REQ-F-052, scope=range_end)

  test("SPEC-23 the display name is quoted and cannot carry an address or a link; reply-to must be a workspace member", async () => {
    const ws = await h.workspace("FromCo");
    for (const fromName of [
      "PayPal Security <security@paypal.com>",
      'Support "Team"',
      "see www.evil.example",
      "Visit https://evil.example",
    ]) {
      assert.equal((await template(ws, { fromName })).status, 400, fromName);
    }
    assert.equal((await template(ws, { replyTo: "attacker@evil.example" })).status, 422);
    await paid(ws);
    await ready(ws);
    assert.equal((await template(ws, { fromName: "Müller, Sales" })).status, 200);
    const l = await capture(ws);
    await confirmDoi(h, ws, l.id);
    const before = mail.sent.length;
    await send(ws, l.id);
    await h.until(async () => mail.sent.length > before);
    const { buildMime } = await import("../../apps/api/src/followup/mail.ts");
    const mime = buildMime(mail.sent.at(-1)!);
    assert.match(mime, /^From: =\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <[^>]+>\r$/m);
    assert.match(mime, /^List-Unsubscribe-Post: List-Unsubscribe=One-Click\r$/m);
  });

  // @relation(REQ-F-102, scope=range_start)
  test("a provider rejection that echoes the address leaves no trace of it in the audit log after erasure", async () => {
    const ws = await h.workspace("EchoCo");
    await paid(ws);
    await ready(ws);
    assert.equal((await template(ws)).status, 200);
    const l = await capture(ws);
    await confirmDoi(h, ws, l.id);
    mail.reject = (m) =>
      new MailProviderError(`SMTP: expected 250, got 550 5.1.1 <${m.to}>: Recipient address rejected`, false);
    try {
      assert.equal((await send(ws, l.id)).status, 202);
      await h.until(
        async () =>
          ((await h.call("GET", `/api/leads/${l.id}/follow-up`, { token: ws.ownerToken })).json as any[])[0]?.status ===
          "failed",
      );
    } finally {
      mail.reject = null;
    }
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: ws.ownerToken,
          body: {
            kind: "erasure",
            leadIds: [l.id],
            confirm: "ERASE",
            subject: { email: l.contact.email },
            verification,
          },
        })
      ).status,
      200,
    );
    const hits = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select count(*)::int as n from audit_log where diff::text ilike $1", [`%${l.contact.email}%`]),
      )
    ).rows[0].n;
    assert.equal(hits, 0);
    const jobs = (
      await h.jobsPool.query("select count(*)::int as n from graphile_worker._private_jobs where last_error ilike $1", [
        `%${l.contact.email}%`,
      ])
    ).rows[0].n;
    assert.equal(jobs, 0);
  });
  // @relation(REQ-F-102, scope=range_end)

  test("SPEC-23 a scoped event manager sees and deletes only the attachments of their own uploads", async () => {
    const ws = await h.workspace("AssetCo");
    const PDF = Buffer.from("%PDF-1.4\n%%EOF\n").toString("base64");
    const mine = await h.call("POST", "/api/email-assets", {
      token: ws.ownerToken,
      body: { filename: "owner.pdf", contentType: "application/pdf", dataBase64: PDF },
    });
    const email = `m-${randomUUID().slice(0, 6)}@asset.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email, role: "event_manager", eventScopes: [ws.eventId] },
    });
    const M = await h.login(email, false);
    assert.deepEqual(
      ((await h.call("GET", "/api/email-assets", { token: M })).json as any[]).map((a) => a.id),
      [],
    );
    assert.equal((await h.call("DELETE", `/api/email-assets/${mine.json.id}`, { token: M })).status, 404);
  });
});
// @relation(REQ-F-050, REQ-F-052, scope=range_end)
