// @relation(TST-070, scope=file)
// Part for mail and consent: fixture rows in the 0720 tables for both tenants (sending_domain,
// mail_policy, mail_event, crm_consent_update, analytics_setting) and a cross-tenant probe per new route.
import assert from "node:assert/strict";
import type { Harness } from "../helpers/harness.ts";
import { ageWorkspace, confirmDoi, verifiedDomain } from "../helpers/mail-ready.ts";
import { doiToken, unsubscribeToken } from "../../apps/api/src/mail/tokens.ts";
import { tenantHashKey } from "../../apps/api/src/repo.ts";
import { runDoi } from "../../apps/api/src/mail/doi.ts";
import { TEST_HASH_SECRET, TEST_DKIM_KEY } from "../helpers/harness.ts";

type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Probe = (ctx: { route: string }) => Promise<void>;
export type MailFixture = { domain: string; consentId: string; doiMessageId: string };
export const MAIL_EVENTS_SECRET = "cross-tenant-mail-events-secret-0001";

/** before the follow-up of the billing fixture: aged workspace, verified domain, the DOI sent and confirmed */
export async function mailFixture(h: Harness, ws: Ws, followUpLead: string, who: string): Promise<MailFixture> {
  process.env.MAIL_EVENTS_SECRET = MAIL_EVENTS_SECRET;
  await ageWorkspace(h, ws);
  const { domain } = await verifiedDomain(h, ws, `${who.toLowerCase()}-mail.example`);
  assert.equal(
    (
      await h.call("PUT", "/api/mail/policy", {
        token: ws.ownerToken,
        body: {
          doiTiming: "on_sync",
          doiReminderDays: 3,
          doiExpiryDays: 14,
          noticeMail: false,
          privacyUrl: `https://${who.toLowerCase()}.example/privacy`,
          contactEmail: `dpo@${who.toLowerCase()}.example`,
        },
      })
    ).status,
    200,
  );
  assert.equal(
    (await h.call("PUT", "/api/privacy/analytics-setting", { token: ws.ownerToken, body: { perPerson: false } }))
      .status,
    200,
  );
  const rec = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select id from consent_record where lead_id = $1 and purpose = 'marketing_email'", [followUpLead]),
    )
  ).rows[0];
  // the DOI was held back while the workspace was not ready; send it now (the sweep would, later)
  await runDoi(
    {
      db: h.db,
      jobs: h.jobs,
      hashSecret: TEST_HASH_SECRET,
      dkimKey: TEST_DKIM_KEY,
      mail: h.mail,
      publicUrl: "http://localhost",
      limits: { requirePaidLicence: true, dailyCapPerTenant: 200, perRecipientPer24h: 3, newWorkspaceDays: 3 },
    },
    ws.tenantId,
    rec.id,
    "doi",
  );
  await confirmDoi(h, ws, followUpLead);
  const msg = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select id from email_message where lead_id = $1 and kind = 'doi'", [followUpLead]),
    )
  ).rows[0];
  // a delivery notification (mail_event) and a CRM consent update row
  const ev = await h.call("POST", `/mail/events/generic/${MAIL_EVENTS_SECRET}`, {
    body: { events: [{ type: "delivery", tenant: ws.tenantId, message: msg.id, ref: `${who}-delivery` }] },
  });
  assert.deepEqual(ev.json.results, ["applied"]);
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q(
      "insert into crm_consent_update (tenant_id, lead_id, change, status, detail) values ($1, $2, 'confirmed', 'not_applicable', 'fixture')",
      [ws.tenantId, followUpLead],
    ),
  );
  return { domain, consentId: rec.id, doiMessageId: msg.id };
}

export function mailProbes(
  getH: () => Harness,
  get: () => { A: Ws; B: Ws & { mail: MailFixture; followUpLead: string } },
  noMarkers: (label: string, text: string) => void,
): Record<string, Probe> {
  const h = new Proxy({}, { get: (_t, k) => (getH() as any)[k] }) as Harness;
  const keyOf = (t: string) => tenantHashKey(TEST_HASH_SECRET, t);
  const own = async (label: string, method: string, path: string, body?: unknown) => {
    const { A } = get();
    const r = await h.call(method, path, { token: A.ownerToken, ...(body !== undefined ? { body } : {}) });
    noMarkers(label, r.text);
    return r;
  };
  const bState = async () => {
    const { B } = get();
    return (
      await h.db.read(B.tenantId, (q) =>
        q.query("select doi_status, withdrawn_at from consent_record where id = $1", [B.mail.consentId]),
      )
    ).rows[0];
  };
  // B's record, signed with A's key (the only key A could know)
  const forgedDoi = () => {
    const { A, B } = get();
    return doiToken(keyOf(A.tenantId), B.tenantId, B.mail.consentId, new Date(Date.now() + 86_400_000), 1);
  };
  return {
    "GET /api/mail/domain": async () => {
      const r = await own("domain", "GET", "/api/mail/domain");
      assert.ok(!r.text.includes(get().B.mail.domain));
    },
    "POST /api/mail/domain": async () => {
      // A may name B's domain, but verification needs B's DNS: A's new row stays pending
      const { A, B } = get();
      const r = await own("add domain", "POST", "/api/mail/domain", { domain: B.mail.domain });
      assert.equal(r.status, 201);
      assert.equal(
        (await h.call("POST", "/api/mail/domain/verify", { token: A.ownerToken })).json.active,
        false,
        "B's published records do not carry A's key",
      );
      assert.equal(
        (await h.db.read(B.tenantId, (q) => q.query("select status from sending_domain where deleted_at is null")))
          .rows[0].status,
        "active",
        "B's domain untouched",
      );
      // restore A's own active domain for the later probes
      await verifiedDomain(h, A, `alpha-mail-${Date.now().toString(36)}.example`);
    },
    "POST /api/mail/domain/verify": async () => {
      await own("verify", "POST", "/api/mail/domain/verify");
      assert.equal(
        (
          await h.db.read(get().B.tenantId, (q) =>
            q.query("select status from sending_domain where deleted_at is null"),
          )
        ).rows[0].status,
        "active",
      );
    },
    "DELETE /api/mail/domain": async () => {
      const { A, B } = get();
      // no tenant can address another tenant's domain: the route acts on the caller's own only
      const before = (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from sending_domain where deleted_at is null"),
        )
      ).rows[0].n;
      const keyOnly = await h.call("DELETE", "/api/mail/domain", { token: A.deviceKey });
      assert.equal(keyOnly.status, 403, "device keys cannot manage the domain");
      assert.equal(
        (
          await h.db.read(B.tenantId, (q) =>
            q.query("select count(*)::int as n from sending_domain where deleted_at is null"),
          )
        ).rows[0].n,
        before,
      );
    },
    "GET /api/mail/policy": async () => {
      const r = await own("policy", "GET", "/api/mail/policy");
      assert.ok(!r.text.includes("beta.example"));
    },
    "PUT /api/mail/policy": async () => {
      await own("put policy", "PUT", "/api/mail/policy", {
        doiTiming: "on_sync",
        doiReminderDays: 3,
        doiExpiryDays: 14,
        noticeMail: false,
        privacyUrl: "https://alpha.example/privacy",
      });
      assert.equal(
        (await h.db.read(get().B.tenantId, (q) => q.query("select privacy_url from mail_policy"))).rows[0].privacy_url,
        "https://beta.example/privacy",
      );
    },
    "GET /api/privacy/doi": async () => {
      const { B } = get();
      assert.equal(
        (await own("doi overview", "GET", `/api/privacy/doi?event=${B.eventId}`)).json.states.confirmed,
        0,
        "B's event counts nothing in A",
      );
      await own("doi overview all", "GET", "/api/privacy/doi");
    },
    "GET /api/leads/:id/consent": async () => {
      const { A, B } = get();
      for (const token of [A.ownerToken, A.deviceKey])
        assert.equal((await h.call("GET", `/api/leads/${B.followUpLead}/consent`, { token })).status, 404);
    },
    "GET /api/consent-texts": async () => {
      const { A } = get();
      for (const token of [A.ownerToken, A.deviceKey])
        noMarkers("consent texts", (await h.call("GET", "/api/consent-texts", { token })).text);
    },
    "GET /api/privacy/analytics-setting": async () =>
      void (await own("analytics setting", "GET", "/api/privacy/analytics-setting")),
    "PUT /api/privacy/analytics-setting": async () => {
      await own("put analytics setting", "PUT", "/api/privacy/analytics-setting", { perPerson: false });
      assert.equal(
        (await h.db.read(get().B.tenantId, (q) => q.query("select count(*)::int as n from analytics_setting"))).rows[0]
          .n,
        1,
      );
    },
    "GET /info/works-council": async () =>
      noMarkers("works council", await (await h.app.request("/info/works-council")).text()),
    "GET /doi/:token": async () => {
      const r = await h.app.request(`/doi/${forgedDoi()}`);
      assert.equal(r.status, 404);
      noMarkers("doi page", await r.text());
    },
    "POST /doi/:token": async () => {
      const r = await h.app.request(`/doi/${forgedDoi()}`, { method: "POST" });
      assert.equal(r.status, 404);
      assert.equal((await bState()).doi_status, "confirmed");
    },
    "GET /doi/:token/no": async () => assert.equal((await h.app.request(`/doi/${forgedDoi()}/no`)).status, 404),
    "POST /doi/:token/no": async () => {
      assert.equal((await h.app.request(`/doi/${forgedDoi()}/no`, { method: "POST" })).status, 404);
      assert.equal((await bState()).withdrawn_at, null, "B's consent not withdrawn");
    },
    "POST /mail/events/:provider/:secret": async () => {
      const { A, B } = get();
      // A's tenant id with B's message id: unknown; nothing suppressed in B
      const r = await h.call("POST", `/mail/events/generic/${MAIL_EVENTS_SECRET}`, {
        body: { events: [{ type: "complaint", tenant: A.tenantId, message: B.mail.doiMessageId }] },
      });
      assert.deepEqual(r.json.results, ["unknown"]);
      assert.equal(
        (
          await h.db.read(B.tenantId, (q) =>
            q.query("select count(*)::int as n from suppression where reason = 'complained'"),
          )
        ).rows[0].n,
        0,
      );
      void unsubscribeToken;
    },
  };
}
