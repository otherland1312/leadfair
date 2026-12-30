// @relation(TST-070, REQ-NF-043, scope=file)
// cross-tenant isolation suite (SPEC-27). Two populated tenants A and B.
//   1. Database: every table in `public` has RLS enabled + forced; the runtime role owns nothing and
//      cannot bypass RLS; tenant A's context sees, changes and creates 0 rows of tenant B.
//   2. API: EVERY registered route is probed with A's credentials against B's data. The test fails
//      when a new route is added without a probe here (route inventory check).
//   3. Jobs: a job carrying tenant A's id cannot act on tenant B's lead.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { unsubscribeToken } from "../../apps/api/src/followup/routes.ts";
import { tenantHashKey } from "../../apps/api/src/repo.ts";
import { appUrl, harness, type Harness, TEST_HASH_SECRET } from "../helpers/harness.ts";
import { TestDevice, syncTokenFor } from "../helpers/sync.ts";
import { DEVICE_TABLES, personKey } from "@leadfair/sync-core";

/** frozen sync contract (docs/sync-contract.md): the projections of schema sync, sorted */
const PROJECTIONS = DEVICE_TABLES.map((t) => t.source).sort();
import { xlsxText } from "../helpers/zip.ts";
import { crmFixture, crmProbes, type CrmFixture } from "../crm/cross-tenant-crm.ts";
import { FakeStripe } from "../helpers/stripe-fake.ts";
import { Receiver } from "../helpers/webhooks.ts";
import { v1Fixture, v1Markers, v1Probes, type V1Fixture } from "./cross-tenant-v1.ts";
import { mailProbes, mailFixture, type MailFixture } from "./cross-tenant-mail.ts";
import { identityFixture, identityProbes, type IdentityFixture } from "./cross-tenant-identity.ts";
import { setupImportFixture, setupImportProbes, type SetupImportFixture } from "./cross-tenant-setup-import.ts";
import { officeProbes } from "./cross-tenant-office.ts";
import { brandingFixture, brandingProbes, type BrandingFixture } from "./cross-tenant-branding.ts";
import { photoFixture, photoProbes, type PhotoFixture } from "./cross-tenant-photos.ts";
import { teamsFixture, teamsProbes, type TeamsFixture } from "../teams/cross-tenant-teams.ts";
import {
  pushAccountsFixture,
  pushAccountsProbes,
  type PushAccountsFixture,
} from "../push/cross-tenant-push-accounts.ts";
import { consoleBridges } from "../../apps/api/src/v1/console.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
type Crm = { integrationId: string; reviewCrm: string; reviewLocal: string; openState: string };
let rx: Receiver;
let A: Ws & Crm & { v1: V1Fixture };
let B: Ws & { v1: V1Fixture } & {
  leadSynced: string;
  leadDraft: string;
  leadCollide: string;
  email: string;
  memberEmail: string;
  markers: string[];
  sync: SyncFixture;
} & Crm & { core: CoreFixture };
let ACore: CoreFixture;
// identity (0730): invites, join codes, offboarding, device pending counts in both tenants
let WId: { A: IdentityFixture; B: IdentityFixture };
let WImp: { wa: SetupImportFixture; wb: SetupImportFixture };
const stripe = new FakeStripe();

// billing and privacy tables (licence, billing, usage, consent, retention, DSAR, suppression, CRM erasure, follow-up,
// setup): every tenant gets rows through the real routes (checkout + signed webhook, DSAR erasure of
// a pushed lead, a sent follow-up), so the per-table checks are not vacuous.
type CoreFixture = {
  licenceId: string;
  sessionId: string;
  assetId: string;
  dsarId: string;
  erasedLead: string;
  followUpLead: string;
  erasureId: string;
  ownerUserId: string;
  noticeId: string;
  invoiceId: string;
  mail: MailFixture;
};
async function coreFixture(ws: Ws, followUpLead: string, who: string): Promise<CoreFixture> {
  const t = ws.ownerToken;
  assert.equal(
    (
      await h.call("PATCH", `/api/events/${ws.eventId}`, {
        token: t,
        body: { startsOn: "2027-04-12", endsOn: "2027-04-16", venue: `${who} Halle` },
      })
    ).status,
    200,
  );
  const co = await h.call("POST", "/api/billing/checkout", {
    token: t,
    body: { plan: "event_s", eventId: ws.eventId },
  });
  assert.equal(co.status, 201, co.text);
  const send = async (type: string, obj: unknown) => {
    const ev = stripe.event(type, obj);
    const r = await h.app.request("/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": ev.signature, "content-type": "application/json" },
      body: ev.body,
    });
    assert.equal(r.status, 200, `${type} webhook`);
  };
  const paid = stripe.paid(co.json.sessionId);
  await send("checkout.session.completed", paid);
  const inv = stripe.addInvoice(
    paid.customer,
    { tenant_id: ws.tenantId, licence_id: co.json.licenceId },
    { number: `INV-${who}` },
  );
  await send("invoice.paid", inv);
  const ownerUserId = (await h.call("GET", "/api/members", { token: t })).json.find(
    (m: any) => m.role === "owner",
  ).userId;
  assert.equal(
    (await h.call("PUT", `/api/billing/licences/${co.json.licenceId}/seats/${ownerUserId}`, { token: t })).status,
    200,
  );
  // the 0401 tables get a row each, so the RLS table sweep is not vacuous
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, async (tx) => {
    await tx.q(
      "insert into billing_alert (tenant_id, kind, licence_id, detail) values ($1, 'reconcile_failed', $2, $3)",
      [ws.tenantId, co.json.licenceId, `${who} fixture alert`],
    );
    await tx.q("insert into seat_block (tenant_id, licence_id, user_id, blocked_by) values ($1, $2, $3, 'test')", [
      ws.tenantId,
      co.json.licenceId,
      ownerUserId,
    ]);
  });
  const notice = await h.call("POST", "/api/consent-notices", {
    token: t,
    body: { purpose: "marketing_email", language: "de", version: `${who}-v2`, body: `${who} Einwilligungstext` },
  });
  assert.equal(notice.status, 201, notice.text);
  const rules = (await h.call("GET", "/api/privacy/retention", { token: t })).json.rules;
  assert.equal(
    (await h.call("PUT", "/api/privacy/retention", { token: t, body: { ...rules, cardImagesDays: 60 } })).status,
    200,
  );
  const asset = await h.call("POST", "/api/email-assets", {
    token: t,
    body: {
      filename: `${who}.pdf`,
      contentType: "application/pdf",
      dataBase64: Buffer.from(`%PDF-1.4 ${who}`).toString("base64"),
    },
  });
  assert.equal(asset.status, 201, asset.text);
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
        token: t,
        body: {
          version: 0,
          template: {
            defaultLanguage: "en",
            fromName: `${who} Sales`,
            variants: [{ key: "a", language: "en", subject: `Hi from ${who}`, body: "Thanks" }],
            attachments: [{ assetId: asset.json.id }],
          },
        },
      })
    ).status,
    200,
  );
  // mail sending: aged workspace, verified sending domain, the visitor confirmed the DOI; 0720 tables get rows
  const mail = await mailFixture(h, ws, followUpLead, who);
  const fu = await h.call("POST", `/api/leads/${followUpLead}/follow-up`, {
    token: t,
    body: { idempotencyKey: `xt-${who}-0001` },
  });
  assert.equal(fu.status, 202, fu.text);
  assert.equal((await h.call("GET", `/api/events/${ws.eventId}/setup`, { token: t })).status, 200);
  // A lead pushed to HubSpot, then erased: dsar_request, suppression, crm_erasure
  const gone = h.lead(ws.eventId, {
    contact: {
      firstName: "Gone",
      lastName: `Erased${who}`,
      email: `gone-${who.toLowerCase()}@erase.test`,
      company: `${who} Erase AG`,
    },
  });
  assert.equal((await h.call("PUT", `/api/leads/${gone.id}`, { token: ws.deviceKey, body: gone })).status, 200);
  await h.until(
    async () => (await h.call("GET", `/api/leads/${gone.id}`, { token: t })).json?.sync?.status === "synced",
  );
  const dsar = await h.call("POST", "/api/privacy/dsar", {
    token: t,
    body: {
      kind: "erasure",
      leadIds: [gone.id],
      confirm: "ERASE",
      subject: { email: gone.contact.email },
      verification: { method: "email_reply", reference: "fixture" },
    },
  });
  assert.equal(dsar.status, 200, dsar.text);
  const erasureId = ((await h.call("GET", "/api/privacy/crm-erasures", { token: t })).json as any[])[0].id;
  await h.until(
    async () =>
      ((await h.call("GET", `/api/leads/${followUpLead}/follow-up`, { token: t })).json as any[])[0]?.status === "sent",
  );
  return {
    licenceId: co.json.licenceId,
    sessionId: co.json.sessionId,
    assetId: asset.json.id,
    dsarId: dsar.json.requestId,
    erasedLead: gone.id,
    followUpLead,
    erasureId,
    ownerUserId,
    noticeId: notice.json.id,
    invoiceId: inv.id,
    mail,
  };
}

// offline sync tables (device, sync_mutation, conflict_log, badge_provider_config, badge_scan): every tenant
// gets rows through the real write path, so the per-table checks below are not vacuous.
type SyncFixture = { deviceId: string; leadId: string; scanId: string };
async function syncFixture(ws: Ws): Promise<SyncFixture> {
  assert.equal(
    (
      await h.call("PUT", `/api/events/${ws.eventId}/badge-provider`, {
        token: ws.ownerToken,
        body: { provider: { provider: "fake" } },
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await h.call("PUT", "/api/secrets/pretix", {
        token: ws.ownerToken,
        body: { value: `tok-${ws.tenantId}`, allowedHost: "pretix.example" },
      })
    ).status,
    200,
  );
  const d1 = new TestDevice();
  const d2 = new TestDevice();
  const create = d1.create(ws.eventId, { source: "badge", rawQr: "LC-1001", contact: { company: "Sync AG" } });
  const r1 = await d1.send(h, ws.deviceKey, [create]);
  assert.equal(r1.json.applied.length, 1, r1.text);
  // two devices edit the same field without seeing each other's value -> conflict_log row
  const late = d1.edit(create.id, { notes: "from d1" });
  const early = d2.edit(create.id, { notes: "from d2" });
  await d1.send(h, ws.deviceKey, [late]);
  await d2.send(h, ws.deviceKey, [early]);
  const scans = await h.until(async () =>
    ((await h.call("GET", "/api/badge-scans", { token: ws.ownerToken })).json as any[]).find(
      (x) => x.leadId === create.id,
    ),
  );
  return { deviceId: d1.id, leadId: create.id, scanId: scans.id };
}

/** CRM fixtures: a review case on the fake CRM (CRM + local dedupe), then a HubSpot connection with one push. */
async function crmFixtures(ws: Ws, who: string, company: string): Promise<Crm> {
  const dupe = h.lead(ws.eventId, {
    contact: {
      firstName: "Rev",
      lastName: `Iew${who}`,
      email: `rev-${who.toLowerCase()}@${company.split(" ")[0]!.toLowerCase()}.test`,
      company,
    },
  });
  const probe = h.lead(ws.eventId, {
    contact: { firstName: "Rev", lastName: `Iew${who}`, company: "Other Holding GmbH" },
  });
  for (const l of [dupe])
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === dupe.id)?.sync
        .status === "synced",
  );
  assert.equal((await h.call("PUT", `/api/leads/${probe.id}`, { token: ws.deviceKey, body: probe })).status, 200);
  const items = await h.until(async () => {
    const r = (await h.call("GET", "/api/review-items", { token: ws.ownerToken })).json as any[];
    return r.length >= 2 ? r : null;
  });
  const conn = await h.connectHubSpot(ws, { externalIdProperty: true });
  const pushed = h.lead(ws.eventId, {
    contact: {
      firstName: "Hub",
      lastName: `Spot${who}`,
      email: `hub-${who.toLowerCase()}@${company.split(" ")[0]!.toLowerCase()}.test`,
      company,
    },
  });
  assert.equal((await h.call("PUT", `/api/leads/${pushed.id}`, { token: ws.deviceKey, body: pushed })).status, 200);
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).find((l) => l.id === pushed.id)?.sync
        .status === "synced",
  );
  const open = await h.call("POST", "/api/integrations", {
    token: ws.ownerToken,
    body: { kind: "hubspot", auth: "oauth" },
  });
  assert.equal(open.status, 201);
  return {
    integrationId: conn.integrationId,
    reviewCrm: items!.find((i) => i.type === "dedupe_crm").id,
    reviewLocal: items!.find((i) => i.type === "dedupe_local").id,
    openState: open.json.state,
  };
}

before(async () => {
  h = await harness({ service: { stripe: stripe.client(), webhookSecret: stripe.webhookSecret } });
  rx = await new Receiver().start();
  A = {
    ...(await h.workspace("Alpha")),
    integrationId: "",
    reviewCrm: "",
    reviewLocal: "",
    openState: "",
    v1: undefined as unknown as V1Fixture,
  };
  const b = await h.workspace("Beta");
  const email = `b-secret-${randomUUID().slice(0, 8)}@beta.test`;
  const memberEmail = `b-member-${randomUUID().slice(0, 8)}@beta.test`;
  // signed booth consent: the follow-up fixture sends to this lead
  const signedConsent = {
    marketingEmail: true,
    capturedAt: new Date().toISOString(),
    noticeVersion: "default-v1",
    language: "en",
    signature: "M0 0 L1 1",
  };
  const synced = h.lead(b.eventId, {
    contact: { firstName: "Bea", lastName: "Secret", email, company: "Beta AG" },
    consent: signedConsent,
  });
  const collide = h.lead(b.eventId, { contact: { firstName: "Bea", lastName: "Collide", email, company: "Beta AG" } });
  const draft = h.lead(b.eventId, { completedAt: undefined, contact: { lastName: "Draft", email } });
  const status = async (id: string) =>
    ((await h.call("GET", "/api/leads", { token: b.deviceKey })).json as any[]).find((l) => l.id === id)?.sync.status;
  // `synced` must reach the CRM first: pushed concurrently, either lead could create the contact and the
  // other would become the review case
  assert.equal((await h.call("PUT", `/api/leads/${synced.id}`, { token: b.deviceKey, body: synced })).status, 200);
  await h.until(async () => (await status(synced.id)) === "synced");
  for (const l of [collide, draft])
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: b.deviceKey, body: l })).status, 200);
  // same e-mail, different last name: that is a review case, not an auto-link
  await h.until(async () => ["synced", "review"].includes(await status(collide.id)));
  assert.equal(
    (
      await h.call("POST", "/api/members", {
        token: b.ownerToken,
        body: { email: memberEmail, role: "booth_staff", eventScopes: [b.eventId] },
      })
    ).status,
    201,
  );
  for (const t of [b.tenantId, A.tenantId]) {
    await h.db.command({ tenantId: t, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "insert into llm_call (tenant_id, task, model, route, region, prompt_version, req_hash) values ($1, 'card.extract.fast', 'm', 'r', 'eu', 'v', 'h')",
        [t],
      ),
    );
    await h.db.command({ tenantId: t, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "insert into extraction_run (tenant_id, id, lead_id, trigger, input_hash, model, route, region, prompt_version) values ($1, $2, $3, 'backfill', 'h', 'm', 'r', 'eu', 'v')",
        [t, randomUUID(), t === b.tenantId ? synced.id : null],
      ),
    );
  }
  // A also gets data in every table, so "A sees only A" is not vacuous either.
  const a1 = h.lead(A.eventId, { consent: signedConsent });
  await h.call("PUT", `/api/leads/${a1.id}`, { token: A.deviceKey, body: a1 });
  // A help request and a confirmed task in both tenants
  for (const [t, ev, leadId] of [
    [b.tenantId, b.eventId, synced.id],
    [A.tenantId, A.eventId, a1.id],
  ] as const) {
    await h.db.command({ tenantId: t, actor: { type: "system", id: "test" } }, async (tx) => {
      await tx.q(
        "insert into help_request (tenant_id, id, event_id, requester_principal, requester_label, topic, expires_at) values ($1, $2, $3, 'user:x', 'Probe', 'Probe help', now() + interval '15 minutes')",
        [t, randomUUID(), ev],
      );
      await tx.q("insert into lead_task (tenant_id, lead_id, text, created_by) values ($1, $2, 'Probe task', 'test')", [
        t,
        leadId,
      ]);
      // signals (0810): a booth signal and its delivery row
      const sig = (
        await tx.q(
          "insert into booth_signal (tenant_id, event_id, kind, lead_id, source_id, dedupe_key, actor_label) values ($1, $2, 'help', $3, 'probe', 'help:probe', 'Probe') returning id",
          [t, ev, leadId],
        )
      ).rows[0].id;
      await tx.q("insert into booth_signal_delivery (tenant_id, signal_id, channel) values ($1, $2, 'probe')", [
        t,
        sig,
      ]);
      // reports (0840): the event's fair cost
      await tx.q(
        "insert into event_cost (tenant_id, event_id, total_cents, updated_by) values ($1, $2, 100000, 'test')",
        [t, ev],
      );
      // drafts (0830): an AI follow-up draft
      await tx.q(
        "insert into followup_draft (tenant_id, lead_id, created_by, model, route, region, prompt_version, language, marketing, subject, body) values ($1, $2, 'test', 'm', 'r', 'eu', 'v', 'en', 'requested_only', 'Probe draft', 'Probe body')",
        [t, leadId],
      );
      // drafts (0831): the per-conversation daily draft quota
      await tx.q("insert into followup_draft_quota (tenant_id, lead_id, n) values ($1, $2, 1)", [t, leadId]);
    });
  }
  await h.until(
    async () =>
      ((await h.call("GET", "/api/leads", { token: A.deviceKey })).json as any[]).find((l) => l.id === a1.id)?.sync
        .status === "synced",
  );
  const bSync = await syncFixture(b);
  await syncFixture(A);
  const bCrm = await crmFixtures(b, "Beta", "Beta AG");
  A = { ...A, ...(await crmFixtures(A, "Alpha", "Alpha GmbH")) };
  const bCore = await coreFixture(b, synced.id, "Beta");
  ACore = await coreFixture(A, a1.id, "Alpha");
  // public API tables (webhook_subscription/_delivery/_attempt, api_idempotency, api_export) in both tenants
  const bV1 = await v1Fixture(h, b, rx, "Beta");
  A = { ...A, v1: await v1Fixture(h, A, rx, "Alpha") };
  B = {
    ...b,
    ...bCrm,
    core: bCore,
    v1: bV1,
    leadSynced: synced.id,
    leadDraft: draft.id,
    leadCollide: collide.id,
    email,
    memberEmail,
    sync: bSync,
    markers: [
      b.tenantId,
      b.eventId,
      synced.id,
      draft.id,
      collide.id,
      email,
      memberEmail,
      b.deviceKeyId,
      b.ownerEmail,
      "Beta Messe",
      "Beta AG",
      bSync.deviceId,
      bSync.leadId,
      bSync.scanId,
      bCrm.integrationId,
      bCrm.reviewCrm,
      bCrm.reviewLocal,
      "IewBeta",
      "SpotBeta",
      bCore.licenceId,
      bCore.sessionId,
      bCore.assetId,
      bCore.dsarId,
      bCore.erasureId,
      bCore.noticeId,
      bCore.invoiceId,
      "INV-Beta",
      "Beta Einwilligungstext",
      "Beta Sales",
      "Beta Halle",
      "Beta.pdf",
      ...v1Markers(bV1),
      "V1PrivateBeta",
      "Beta hook",
    ],
  };
  WId = { A: await identityFixture(h, A, "Alpha"), B: await identityFixture(h, B, "Beta") };
  B.markers.push(...WId.B.markers);
  // person tables (review rows, merge provenance, blocked shared addresses) for both tenants
  for (const t of [A.tenantId, B.tenantId]) {
    await h.db.command({ tenantId: t, actor: { type: "system", id: "test" } }, async (tx) => {
      const lead = (
        await tx.q("select id, person_id from lead where tenant_id = $1 and person_id is not null limit 1", [t])
      ).rows[0];
      await tx.q(
        "insert into person_key_block (tenant_id, key, reason) values ($1, encode(sha256(convert_to($2, 'UTF8')), 'hex'), 'names') on conflict do nothing",
        [t, `block:${t}`],
      );
      await tx.q(
        "insert into person_merge (tenant_id, survivor, absorbed, bridging_lead, undone_at) values ($1, $2, gen_random_uuid(), $3, now())",
        [t, lead.person_id, lead.id],
      );
      await tx.q(
        "insert into person_suggestion (tenant_id, lead_id, person_id, reason, key_kind) values ($1, $2, $3, 'name_mismatch', 'email') on conflict do nothing",
        [t, lead.id, lead.person_id],
      );
    });
  }
  // CRM push tables (incident, health, written hashes, routing rule, digest) for both tenants
  WCrm.A = await crmFixture(h, A, a1.id, "Alpha");
  WCrm.B = await crmFixture(h, B, B.leadSynced, "Beta");
  B.markers.push(WCrm.B.incidentId, WCrm.B.ruleId, "beta keyaccount", "Beta-fixture", "Beta-remote");
  // setup and import tables (badge source, setup notice, organiser import) for both tenants
  WImp = { wa: await setupImportFixture(h, A, "Alpha"), wb: await setupImportFixture(h, B, "Beta") };
  B.markers.push(WImp.wb.marker, WImp.wb.importId, WImp.wb.partialId);
  // @relation(US-124, scope=range_start)
  // Branding tables for both tenants
  WB = { A: await brandingFixture(h, A, "Alpha"), B: await brandingFixture(h, B, "Beta") };
  // @relation(US-124, scope=range_end)
  B.markers.push(WB.B.sha);
  // @relation(US-125, scope=range_start)
  // Member photos for both tenants
  WP = { A: await photoFixture(h, A, "Alpha"), B: await photoFixture(h, B, "Beta") };
  // @relation(US-125, scope=range_end)
  B.markers.push(WP.B.sha);
  // @relation(US-261, US-248, scope=range_start)
  // Teams channels, queued cards, Teams addresses for both tenants
  WT = { A: await teamsFixture(h, A, "Alpha"), B: await teamsFixture(h, B, "Beta") };
  // @relation(US-261, US-248, scope=range_end)
  B.markers.push(...WT.B.markers);
  // push and accounts (0811, 0812): push tokens, switches, sends, opens, account rows, owner cache, key-account rule
  WPA = {
    A: await pushAccountsFixture(h, A, a1.id, "Alpha"),
    B: await pushAccountsFixture(h, B, B.leadSynced, "Beta"),
  };
});
let WT = {} as { A: TeamsFixture; B: TeamsFixture };
let WPA = {} as { A: PushAccountsFixture; B: PushAccountsFixture };
let WB = {} as { A: BrandingFixture; B: BrandingFixture };
let WP = {} as { A: PhotoFixture; B: PhotoFixture };
const WCrm = {} as { A: CrmFixture; B: CrmFixture };
after(async () => {
  await rx?.stop();
  await h?.stop();
});

const noMarkers = (label: string, text: string) => {
  for (const m of B.markers) assert.ok(!text.includes(m), `${label} leaked tenant B data (${m})`);
};

// @relation(TST-070, REQ-NF-043, scope=range_start)
// ---------------------------------------------------------------- 1. database
describe("database: RLS on every table, runtime role cannot bypass it", () => {
  test("every table in schema public has RLS enabled and forced, and leadfair_app owns none", async () => {
    const r = await h.owner.query(`
      select c.relname, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) as owner,
             (select count(*) from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p') order by 1`);
    const tables = r.rows.filter((t) => t.relname !== "schema_migrations");
    assert.ok(tables.length >= 15, `expected the full schema, got ${tables.length} tables`);
    for (const t of tables) {
      assert.equal(t.relrowsecurity, true, `${t.relname}: RLS not enabled`);
      assert.equal(t.relforcerowsecurity, true, `${t.relname}: RLS not forced`);
      assert.ok(Number(t.policies) >= 1, `${t.relname}: no policy`);
      assert.notEqual(t.owner, "leadfair_app", `${t.relname} owned by the runtime role`);
    }
    const sm = await h.db.pool.query("select has_table_privilege('leadfair_app', 'schema_migrations', 'select') as ok");
    assert.equal(sm.rows[0].ok, false, "schema_migrations (no RLS, no tenant data) is not readable by the app");
  });

  test("runtime roles: not superuser, NOBYPASSRLS; only owner-scoped auth policies exist besides tenant_isolation", async () => {
    const roles = await h.owner.query(
      "select rolname, rolsuper, rolbypassrls from pg_roles where rolname in ('leadfair_app', 'leadfair_jobs', 'leadfair_owner')",
    );
    assert.equal(roles.rowCount, 3);
    for (const r of roles.rows) assert.deepEqual([r.rolsuper, r.rolbypassrls], [false, false], r.rolname);
    const pol = await h.owner.query(
      "select polname, polrelid::regclass::text as tbl, polroles::regrole[]::text[] as roles from pg_policy order by 2, 1",
    );
    for (const p of pol.rows) {
      if (p.polname === "tenant_isolation" || p.polname === "member_of_current_tenant") continue;
      // the sync feed reads the two projections (SELECT only) for the subscription's initial copy
      if (p.polname === "feed_read") {
        assert.ok(
          PROJECTIONS.includes(p.tbl) && p.roles.join() === "leadfair_sync_feed",
          `feed_read on ${p.tbl} for ${p.roles}`,
        );
        continue;
      }
      assert.equal(p.polname, "auth_definer", `unexpected policy ${p.polname} on ${p.tbl}`);
      assert.deepEqual(p.roles, ["leadfair_owner"], `${p.tbl}.auth_definer must apply to leadfair_owner only`);
      // identity (0730): sessions, sign-in links, MFA, invites, join codes, offboarding are read
      // by the 0730 definer lookups
      assert.ok(
        [
          "app_user",
          "membership",
          "tenant",
          "api_key",
          "auth_session",
          "user_mfa",
          "sign_in_link",
          "invite",
          "join_code",
          "member_offboarding",
        ].includes(p.tbl),
        `auth_definer on unexpected table ${p.tbl}`,
      );
    }
    // PowerSync source role: NOBYPASSRLS, and no access to this database at all: it
    // replicates from the separate sync database (tests/sync/sync-role.int.test.ts). The source role
    // has no CONNECT here and no grant on any table.
    for (const role of ["leadfair_ps_source"]) {
      const c = (await h.owner.query("select has_database_privilege($1, current_database(), 'connect') as c", [role]))
        .rows[0].c;
      assert.equal(c, false, `${role} cannot connect to the main database`);
      const privs = await h.owner.query(
        "select count(*)::int as n from information_schema.role_table_grants where grantee = $1",
        [role],
      );
      assert.equal(privs.rows[0].n, 0, `${role} has no table grant here`);
    }
    const src = (
      await h.owner.query("select rolsuper, rolbypassrls from pg_roles where rolname = 'leadfair_ps_source'")
    ).rows[0];
    assert.deepEqual([src.rolsuper, src.rolbypassrls], [false, false], "leadfair_ps_source attributes");
    // the internal feed: SELECT on the two projections only (through its policy), never handed out
    const feed = await h.owner.query(
      `select table_schema || '.' || table_name as t, privilege_type from information_schema.role_table_grants where grantee = 'leadfair_sync_feed' order by 1, 2`,
    );
    assert.deepEqual(
      feed.rows.map((r) => `${r.t}:${r.privilege_type}`),
      PROJECTIONS.map((t) => `${t}:SELECT`),
      "leadfair_sync_feed reads the projections only",
    );
    // the projections: RLS on (owner-written through SECURITY DEFINER triggers, so not forced),
    // owned by leadfair_owner, unreadable for the runtime and jobs roles
    const proj = await h.owner.query(`select c.relname, c.relrowsecurity, pg_get_userbyid(c.relowner) as owner,
        (select array_agg(polname::text) from pg_policy p where p.polrelid = c.oid) as policies
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'sync' and c.relkind in ('r', 'p') order by 1`);
    assert.deepEqual(
      proj.rows.map((r) => `sync.${r.relname}`),
      PROJECTIONS,
      "schema sync holds only the projections",
    );
    for (const t of proj.rows)
      assert.deepEqual(
        [t.relrowsecurity, t.owner, [...t.policies].sort()],
        [true, "leadfair_owner", ["feed_read", "tenant_isolation"]],
        `sync.${t.relname}`,
      );
    const others = await h.owner.query(
      `select r.rolname, has_schema_privilege(r.rolname, 'sync', 'usage') as u from pg_roles r where r.rolname in ('leadfair_app', 'leadfair_jobs', 'leadfair_ps_storage')`,
    );
    for (const r of others.rows) assert.equal(r.u, false, `${r.rolname} has no access to schema sync`);
    const jobsOnLead = await h.owner.query("select has_table_privilege('leadfair_jobs', 'lead', 'select') as ok");
    assert.equal(jobsOnLead.rows[0].ok, false, "jobs role cannot read tenant tables");
    const appOnJobs = await h.jobsPool.query(
      "select has_table_privilege('leadfair_app', 'graphile_worker._private_jobs', 'select') as ok",
    );
    assert.equal(appOnJobs.rows[0].ok, false, "app role cannot read job tables (payloads of all tenants)");
  });

  // base tables only: the view consent_text_current (security invoker) inherits consent_notice's RLS
  test("tenant A context: 0 rows of B readable, updatable, deletable in every tenant table; B has rows in each", async () => {
    const cols = await h.owner.query(
      "select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' where c.table_schema = 'public' and c.column_name = 'tenant_id' order by 1",
    );
    const tables = cols.rows.map((r) => r.table_name as string);
    for (const t of [...tables, "tenant"]) {
      const col = t === "tenant" ? "id" : "tenant_id";
      const bCount = await h.db.read(B.tenantId, (q) =>
        q.query(`select count(*)::int as n from ${t} where ${col} = $1`, [B.tenantId]),
      );
      assert.ok(bCount.rows[0].n > 0, `fixture: tenant B has no rows in ${t} (test would be vacuous)`);
      const seen = await h.db.read(A.tenantId, (q) =>
        q.query(
          `select count(*) filter (where ${col} = $1)::int as foreign_rows, count(*) filter (where ${col} = $2)::int as own from ${t}`,
          [B.tenantId, A.tenantId],
        ),
      );
      assert.equal(seen.rows[0].foreign_rows, 0, `${t}: tenant A sees B rows`);
      assert.ok(seen.rows[0].own > 0, `${t}: tenant A sees none of its own rows`);
      for (const sql of [`update ${t} set ${col} = ${col} where ${col} = $1`, `delete from ${t} where ${col} = $1`]) {
        const res = await h.db
          .command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) => tx.q(sql, [B.tenantId]))
          .then((r) => ({ n: r.rowCount, err: null as string | null }))
          .catch((e: Error) => ({ n: 0, err: e.message }));
        if (res.err) assert.match(res.err, /permission denied|append-only/, `${t}: unexpected error ${res.err}`);
        else assert.equal(res.n, 0, `${t}: "${sql.split(" ")[0]}" touched B rows`);
      }
    }
  });

  test("tenant A context: inserting a row for B and moving A's row to B both fail", async () => {
    const tables = (
      await h.owner.query(
        "select c.table_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name and t.table_type = 'BASE TABLE' where c.table_schema = 'public' and c.column_name = 'tenant_id'",
      )
    ).rows.map((r) => r.table_name);
    for (const t of tables) {
      await assert.rejects(
        h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
          tx.q(`insert into ${t} (tenant_id) values ($1)`, [B.tenantId]),
        ),
        /row-level security|permission denied/,
        t,
      );
    }
    await assert.rejects(
      h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
        tx.q("update lead set tenant_id = $1 where tenant_id = $2", [B.tenantId, A.tenantId]),
      ),
      /row-level security/,
    );
    await assert.rejects(
      h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
        tx.q("insert into tenant (id, name) values ($1, 'x')", [randomUUID()]),
      ),
      /row-level security/,
      "a tenant context cannot create other tenants",
    );
  });

  test("no tenant context = no rows; the setting never survives into the next pool checkout", async () => {
    const pool = new pg.Pool({ connectionString: appUrl(), max: 1 });
    try {
      for (const t of ["tenant", "lead", "event", "api_key", "audit_log", "membership", "app_user"]) {
        assert.equal(
          (await pool.query(`select count(*)::int as n from ${t}`)).rows[0].n,
          0,
          `${t} visible without tenant context`,
        );
      }
      const c = await pool.connect();
      await c.query("begin");
      await c.query("select set_config('app.tenant_id', $1, true)", [A.tenantId]);
      assert.ok((await c.query("select count(*)::int as n from lead")).rows[0].n > 0);
      await c.query("commit");
      c.release();
      const after = await pool.query(
        "select coalesce(current_setting('app.tenant_id', true), '') as t, (select count(*)::int from lead) as n",
      );
      assert.deepEqual(after.rows[0], { t: "", n: 0 }, "SET LOCAL leaked across transactions");
      await assert.rejects(
        pool.query("select set_config('app.tenant_id', 'not-a-uuid', false); select count(*) from lead"),
        /invalid input syntax for type uuid/,
        "garbage tenant id fails closed",
      );
    } finally {
      await pool.end();
    }
  });

  test("runtime role cannot disable RLS, take the owner role, or rewrite audit history", async () => {
    const tx = (sql: string) =>
      h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (t) => t.q(sql));
    await assert.rejects(tx("alter table lead disable row level security"), /must be owner/);
    await assert.rejects(tx("alter table lead no force row level security"), /must be owner/);
    await assert.rejects(tx("set role leadfair_owner"), /permission denied/);
    await assert.rejects(tx("drop policy tenant_isolation on lead"), /must be owner/);
    await assert.rejects(tx("update audit_log set action = 'x'"), /permission denied/);
    await assert.rejects(tx("delete from audit_log"), /permission denied/);
  });

  test("SECURITY DEFINER auth lookups reveal nothing beyond the presented credential", async () => {
    const wrong = await h.db.unscoped("select * from auth_api_key($1, $2)", [B.deviceKeyId, "0".repeat(64)]);
    assert.equal(wrong.rowCount, 0, "a key id without the secret yields nothing");
    const m = await h.db.unscoped("select * from auth_memberships($1, $2)", ["urn:leadfair:dev", A.ownerEmail]);
    assert.deepEqual(
      m.rows.map((r) => r.tenant_id),
      [A.tenantId],
    );
    await assert.rejects(h.db.unscoped("select * from lead", []), /limited to the auth_\* lookup functions/);
  });
});
// @relation(TST-070, REQ-NF-043, scope=range_end)

// ---------------------------------------------------------------- 2. API, every route
type Probe = (ctx: { route: string }) => Promise<void>;
const PROBES: Record<string, Probe> = {
  "GET /api/health": async () => noMarkers("health", (await h.call("GET", "/api/health")).text),
  "GET /api/ready": async () => noMarkers("ready", (await h.call("GET", "/api/ready")).text),
  // brand logo files (brand.ts): static, the same bytes for everyone, a token changes nothing; unknown names 404
  "GET /brand/:file": async () => {
    const anon = await h.call("GET", "/brand/leadfair-lockup.svg");
    const asA = await h.call("GET", "/brand/leadfair-lockup.svg", { token: A.ownerToken });
    assert.equal(anon.status, 200);
    assert.equal(asA.text, anon.text);
    noMarkers("brand", anon.text);
    assert.equal((await h.call("GET", "/brand/..%2F..%2F.env")).status, 404);
  },
  "POST /api/dev/login": async () =>
    noMarkers("dev login", (await h.call("POST", "/api/dev/login", { body: { email: "x@alpha.test" } })).text),
  "GET /api/me": async () => {
    const r = await h.call("GET", "/api/me", { token: A.ownerToken });
    assert.deepEqual(
      r.json.memberships.map((m: any) => m.tenantId),
      [A.tenantId],
    );
    noMarkers("me", r.text);
  },
  "POST /api/tenants": async () => {
    const r = await h.call("POST", "/api/tenants", {
      token: await h.login(`new-${randomUUID().slice(0, 6)}@x.test`),
      body: { name: "Gamma" },
    });
    assert.equal(r.status, 201);
    noMarkers("signup", r.text);
  },
  "GET /api/tenant": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      const r = await h.call("GET", "/api/tenant", { token });
      assert.equal(r.json.id, A.tenantId);
      assert.equal(
        (await h.call("GET", "/api/tenant", { token, headers: { "x-tenant-id": B.tenantId } })).status,
        403,
        "X-Tenant-Id for a foreign workspace",
      );
    }
  },
  "GET /api/members": async () =>
    noMarkers("members", (await h.call("GET", "/api/members", { token: A.ownerToken })).text),
  "POST /api/members": async () => {
    const r = await h.call("POST", "/api/members", {
      token: A.ownerToken,
      body: { email: "s@alpha.test", role: "booth_staff", eventScopes: [B.eventId] },
    });
    assert.equal(r.status, 400, "eventScopes pointing at B's event are rejected");
  },
  "GET /api/api-keys": async () =>
    noMarkers("api-keys", (await h.call("GET", "/api/api-keys", { token: A.ownerToken })).text),
  "POST /api/api-keys": async () => {
    const r = await h.call("POST", "/api/api-keys", {
      token: A.ownerToken,
      body: { name: "x", scopes: ["lead.read"], eventScopes: [B.eventId] },
    });
    assert.equal(r.status, 400);
  },
  "DELETE /api/api-keys/:id": async () => {
    assert.equal((await h.call("DELETE", `/api/api-keys/${B.deviceKeyId}`, { token: A.ownerToken })).status, 404);
    assert.equal((await h.call("GET", "/api/tenant", { token: B.deviceKey })).status, 200, "B's key still works");
  },
  "GET /api/events": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      noMarkers("events", (await h.call("GET", "/api/events", { token })).text);
  },
  "POST /api/events": async () => {
    const r = await h.call("POST", "/api/events", {
      token: A.ownerToken,
      body: { slug: "beta-slug-check", name: "A2", questionnaire: { id: "q", title: "t", questions: [] } },
    });
    assert.equal(r.status, 201);
    noMarkers("create event", r.text);
  },
  "GET /api/events/:id": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/events/${B.eventId}`, { token })).status, 404);
  },
  "GET /api/config": async () => {
    assert.equal((await h.call("GET", `/api/config?event=${B.eventId}`, { token: A.deviceKey })).status, 404);
    noMarkers("config", (await h.call("GET", "/api/config", { token: A.deviceKey })).text);
  },
  "POST /api/extract": async () => {
    const r = await h.call("POST", "/api/extract", {
      token: A.deviceKey,
      body: { image: "data:image/png;base64,iVBORw0KGgo=" },
    });
    assert.equal(r.status, 200);
    noMarkers("extract", r.text);
  },
  "POST /api/qr": async () =>
    noMarkers(
      "qr",
      (await h.call("POST", "/api/qr", { token: A.deviceKey, body: { text: "BEGIN:VCARD\nFN:X\nEND:VCARD" } })).text,
    ),
  "PUT /api/leads/:id": async () => {
    // Referencing B's event: unknown in A.
    const withB = h.lead(B.eventId);
    assert.equal((await h.call("PUT", `/api/leads/${withB.id}`, { token: A.deviceKey, body: withB })).status, 400);
    // Same client id as B's lead (collision attack): creates A's own row, B's row untouched.
    const collide = h.lead(A.eventId, {
      id: B.leadCollide,
      contact: { lastName: "Overwrite", email: "attacker@alpha.test" },
    });
    const r = await h.call("PUT", `/api/leads/${B.leadCollide}`, { token: A.deviceKey, body: collide });
    assert.equal(r.status, 200);
    noMarkers("put collide", r.text.replace(B.leadCollide, ""));
    const bView = (await h.call("GET", "/api/leads", { token: B.deviceKey })).json.find(
      (l: any) => l.id === B.leadCollide,
    );
    assert.equal(bView.contact.lastName, "Collide", "B's lead was not modified");
  },
  "GET /api/leads": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      noMarkers("leads", (await h.call("GET", "/api/leads", { token })).text.replaceAll(B.leadCollide, ""));
      assert.deepEqual((await h.call("GET", `/api/leads?event=${B.eventId}`, { token })).json, []);
    }
  },
  "GET /api/leads/:id/log": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}/log`, { token })).status, 404);
  },
  "POST /api/leads/:id/review": async () => {
    assert.equal(
      (await h.call("POST", `/api/leads/${B.leadSynced}/review`, { token: A.ownerToken, body: { action: "approve" } }))
        .status,
      404,
    );
  },
  "GET /api/leads/:id/extraction": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}/extraction`, { token })).status, 404);
  },
  "POST /api/leads/:id/retry": async () =>
    assert.equal((await h.call("POST", `/api/leads/${B.leadSynced}/retry`, { token: A.ownerToken })).status, 404),
  "GET /api/leads.csv": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      noMarkers("csv", (await h.call("GET", "/api/leads.csv", { token })).text.replaceAll(B.leadCollide, ""));
      assert.equal((await h.call("GET", `/api/leads.csv?event=${B.eventId}`, { token })).status, 404);
    }
  },
  "GET /api/crm": async () =>
    noMarkers("crm", (await h.call("GET", "/api/crm", { token: A.ownerToken })).text.replaceAll(B.leadCollide, "")),
  // ---------- CRM: integrations, mappings, review queue, error queue, exports
  // server-wide: the connectors this server ships; nothing of any tenant
  "GET /api/crm/connectors": async () => {
    const r = await h.call("GET", "/api/crm/connectors", { token: A.ownerToken });
    assert.equal(r.status, 200);
    noMarkers("crm connectors", r.text);
    assert.ok(!/clientSecret|accessToken|"secret"/.test(r.text), "no credentials in responses");
  },
  "GET /api/integrations": async () => {
    const r = await h.call("GET", "/api/integrations", { token: A.ownerToken });
    assert.ok((r.json as any[]).some((i) => i.id === A.integrationId));
    noMarkers("integrations", r.text);
    assert.ok(!/accessToken|refreshToken|"secret"/.test(r.text), "no credentials in responses");
  },
  "POST /api/integrations": async () => {
    const r = await h.call("POST", "/api/integrations", {
      token: A.ownerToken,
      body: { kind: "salesforce", auth: "oauth" },
    });
    assert.equal(r.status, 201);
    noMarkers("start oauth", r.text);
  },
  "POST /api/integrations/oauth/complete": async () => {
    const r = await h.call("POST", "/api/integrations/oauth/complete", {
      token: A.ownerToken,
      body: { state: B.openState, code: "x" },
    });
    assert.equal(r.status, 409, "B's OAuth state is unknown in A");
    const left = await h.db.read(B.tenantId, (q) =>
      q.query("select count(*)::int as n from oauth_state where used_at is null"),
    );
    assert.ok(left.rows[0].n >= 1, "B's pending state was not consumed");
  },
  "GET /api/integrations/:id": async () =>
    assert.equal((await h.call("GET", `/api/integrations/${B.integrationId}`, { token: A.ownerToken })).status, 404),
  "DELETE /api/integrations/:id": async () => {
    assert.equal((await h.call("DELETE", `/api/integrations/${B.integrationId}`, { token: A.ownerToken })).status, 404);
    assert.equal(
      (await h.call("GET", `/api/integrations/${B.integrationId}`, { token: B.ownerToken })).json.status,
      "active",
      "B's integration untouched",
    );
  },
  "POST /api/integrations/:id/test": async () =>
    assert.equal(
      (await h.call("POST", `/api/integrations/${B.integrationId}/test`, { token: A.ownerToken })).status,
      404,
    ),
  "GET /api/integrations/:id/schema": async () =>
    assert.equal(
      (await h.call("GET", `/api/integrations/${B.integrationId}/schema`, { token: A.ownerToken })).status,
      404,
    ),
  "GET /api/integrations/:id/templates": async () =>
    assert.equal(
      (await h.call("GET", `/api/integrations/${B.integrationId}/templates`, { token: A.ownerToken })).status,
      404,
    ),
  "GET /api/integrations/:id/targets": async () =>
    assert.equal(
      (
        await h.call("GET", `/api/integrations/${B.integrationId}/targets?object=contacts&source=contact.email`, {
          token: A.ownerToken,
        })
      ).status,
      404,
    ),
  "GET /api/integrations/:id/mappings": async () =>
    assert.equal(
      (await h.call("GET", `/api/integrations/${B.integrationId}/mappings`, { token: A.ownerToken })).status,
      404,
    ),
  "POST /api/integrations/:id/mappings": async () =>
    assert.equal(
      (
        await h.call("POST", `/api/integrations/${B.integrationId}/mappings`, {
          token: A.ownerToken,
          body: { template: "contact_company" },
        })
      ).status,
      404,
    ),
  "GET /api/integrations/:id/mappings/:version": async () =>
    assert.equal(
      (await h.call("GET", `/api/integrations/${B.integrationId}/mappings/1`, { token: A.ownerToken })).status,
      404,
    ),
  "POST /api/integrations/:id/mappings/:version/preview": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/integrations/${B.integrationId}/mappings/1/preview`, {
          token: A.ownerToken,
          body: {},
        })
      ).status,
      404,
    );
    const own = await h.call("POST", `/api/integrations/${A.integrationId}/mappings/1/preview`, {
      token: A.ownerToken,
      body: { leadId: B.leadSynced },
    });
    assert.equal(own.status, 404, "B's lead as preview sample");
  },
  "POST /api/integrations/:id/mappings/:version/activate": async () =>
    assert.equal(
      (await h.call("POST", `/api/integrations/${B.integrationId}/mappings/1/activate`, { token: A.ownerToken }))
        .status,
      404,
    ),
  "POST /api/integrations/:id/backfill": async () =>
    assert.equal(
      (await h.call("POST", `/api/integrations/${B.integrationId}/backfill`, { token: A.ownerToken })).status,
      404,
    ),
  "GET /api/review-items": async () => {
    const r = await h.call("GET", "/api/review-items?status=all", { token: A.ownerToken });
    assert.ok((r.json as any[]).some((i) => i.id === A.reviewCrm));
    noMarkers("review items", r.text);
    assert.deepEqual((await h.call("GET", `/api/review-items?event=${B.eventId}`, { token: A.ownerToken })).json, []);
  },
  "GET /api/review-items/:id": async () => {
    for (const id of [B.reviewCrm, B.reviewLocal])
      assert.equal((await h.call("GET", `/api/review-items/${id}`, { token: A.ownerToken })).status, 404);
  },
  "POST /api/review-items/:id/decision": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/review-items/${B.reviewCrm}/decision`, {
          token: A.ownerToken,
          body: { decision: "approve" },
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.call("GET", `/api/review-items/${B.reviewCrm}`, { token: B.ownerToken })).json.status,
      "open",
      "B's item untouched",
    );
  },
  "GET /api/sync-errors": async () =>
    noMarkers("sync errors", (await h.call("GET", "/api/sync-errors", { token: A.ownerToken })).text),
  "POST /api/sync-errors/:leadId/retry": async () =>
    assert.equal(
      (
        await h.call("POST", `/api/sync-errors/${B.leadSynced}/retry`, {
          token: A.ownerToken,
          body: { contact: { email: "x@alpha.test" } },
        })
      ).status,
      404,
    ),
  "POST /api/sync-errors/retry-all": async () => {
    const before = await h.db.read(B.tenantId, (q) =>
      q.query("select lead_id, status from lead_sync order by lead_id"),
    );
    assert.equal((await h.call("POST", "/api/sync-errors/retry-all", { token: A.ownerToken, body: {} })).status, 202);
    const after = await h.db.read(B.tenantId, (q) => q.query("select lead_id, status from lead_sync order by lead_id"));
    assert.deepEqual(after.rows, before.rows, "B's sync states untouched");
  },
  "GET /api/leads.xlsx": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      const r = await h.call("GET", "/api/leads.xlsx", { token });
      assert.equal(r.status, 200);
      noMarkers("xlsx", xlsxText(r.buf).replaceAll(B.leadCollide, ""));
      assert.equal((await h.call("GET", `/api/leads.xlsx?event=${B.eventId}`, { token })).status, 404);
    }
  },
  "GET /api/leads.vcf": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      noMarkers("vcf", (await h.call("GET", "/api/leads.vcf", { token })).text.replaceAll(B.leadCollide, ""));
      assert.equal((await h.call("GET", `/api/leads.vcf?event=${B.eventId}`, { token })).status, 404);
    }
  },
  "GET /api/audit": async () =>
    noMarkers(
      "audit",
      (await h.call("GET", "/api/audit?limit=1000", { token: A.ownerToken })).text.replaceAll(B.leadCollide, ""),
    ),
  "GET /api/audit/verify": async () => {
    const r = await h.call("GET", "/api/audit/verify", { token: A.ownerToken });
    assert.equal(r.json.ok, true);
    const own = await h.db.read(A.tenantId, (q) => q.query("select count(*)::int as n from audit_log"));
    assert.equal(r.json.count, own.rows[0].n);
  },
  // ---------- offline sync, devices, badges ----------
  "GET /api/sync/token": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      const r = await syncTokenFor(h, token);
      assert.equal(r.status, 200);
      const claims = JSON.parse(Buffer.from(r.json.token.split(".")[1], "base64url").toString());
      assert.equal(claims.tid, A.tenantId);
      noMarkers("sync token claims", JSON.stringify(claims));
    }
  },
  "POST /api/sync/mutations": async () => {
    const d = new TestDevice();
    const intoB = await d.send(h, A.deviceKey, [d.create(B.eventId)]);
    assert.deepEqual(
      intoB.json.rejected.map((x: any) => x.code),
      ["unknown_event"],
      "B's event does not exist for A",
    );
    const patchB = await d.send(h, A.deviceKey, [d.edit(B.sync.leadId, { "contact.lastName": "Overwrite" })]);
    assert.deepEqual(
      patchB.json.rejected.map((x: any) => x.code),
      ["missing_create_fields"],
      "B's lead id is unknown in A",
    );
    const collide = await d.send(h, A.deviceKey, [
      d.create(A.eventId, { id: B.sync.leadId, contact: { lastName: "Overwrite" } }),
    ]);
    assert.equal(collide.json.applied.length, 1, "same client id creates A's own row");
    noMarkers("sync response", collide.text.replaceAll(B.sync.leadId, ""));
    const bLead = (await h.call("GET", "/api/leads", { token: B.deviceKey })).json.find(
      (l: any) => l.id === B.sync.leadId,
    );
    assert.notEqual(bLead.contact.lastName, "Overwrite", "B's lead was not modified");
  },
  // sync contract (docs/sync-contract.md): person lookup, team view, consent texts, capabilities
  "POST /api/sync/person-lookup": async () => {
    const key = personKey("email", B.email)!;
    const inB = await h.call("POST", "/api/sync/person-lookup", {
      token: A.ownerToken,
      body: { event: B.eventId, keys: [key] },
    });
    assert.ok(
      inB.status === 200 ? inB.json.conversations.length === 0 : inB.status === 403 || inB.status === 404,
      `B's event from A: ${inB.status} ${inB.text}`,
    );
    const r = await h.call("POST", "/api/sync/person-lookup", {
      token: A.ownerToken,
      body: { event: A.eventId, keys: [key] },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json.conversations, [], "B's person is not found from A");
    noMarkers("person lookup", r.text);
  },
  "GET /api/sync/team": async () => {
    assert.notEqual((await h.call("GET", `/api/sync/team?event=${B.eventId}`, { token: A.ownerToken })).status, 500);
    noMarkers(
      "team view (B's event id)",
      (await h.call("GET", `/api/sync/team?event=${B.eventId}`, { token: A.ownerToken })).text.replaceAll(
        B.eventId,
        "",
      ),
    );
    // A's collision rows reuse B's ids on purpose (see the grid probe)
    noMarkers(
      "team view",
      (await h.call("GET", `/api/sync/team?event=${A.eventId}`, { token: A.ownerToken })).text
        .replaceAll(B.leadCollide, "")
        .replaceAll(B.sync.leadId, "")
        .replaceAll(B.v1.leadId, ""),
    );
  },
  "GET /api/sync/team-members": async () => {
    const inB = await h.call("GET", `/api/sync/team-members?event=${B.eventId}`, { token: A.ownerToken });
    assert.notEqual(inB.status, 500);
    noMarkers("team members (B's event id)", inB.text.replaceAll(B.eventId, ""));
    noMarkers(
      "team members",
      (await h.call("GET", `/api/sync/team-members?event=${A.eventId}`, { token: A.ownerToken })).text,
    );
  },
  "GET /api/sync/consent-texts": async () =>
    noMarkers("consent texts", (await h.call("GET", "/api/sync/consent-texts", { token: A.ownerToken })).text),
  "GET /api/sync/capabilities": async () =>
    noMarkers("capabilities", (await h.call("GET", "/api/sync/capabilities", { token: A.ownerToken })).text),
  "GET /api/devices": async () =>
    noMarkers("devices", (await h.call("GET", "/api/devices", { token: A.ownerToken })).text),
  "POST /api/devices/:id/wipe": async () => {
    assert.equal((await h.call("POST", `/api/devices/${B.sync.deviceId}/wipe`, { token: A.ownerToken })).status, 404);
    assert.equal(
      (await h.call("GET", "/api/devices", { token: B.ownerToken })).json.find((d: any) => d.id === B.sync.deviceId)
        .wipeRequestedAt,
      null,
      "B's device was not wiped",
    );
  },
  "GET /api/events/:id/badge-provider": async () =>
    assert.equal((await h.call("GET", `/api/events/${B.eventId}/badge-provider`, { token: A.ownerToken })).status, 404),
  "PUT /api/events/:id/badge-provider": async () =>
    assert.equal(
      (
        await h.call("PUT", `/api/events/${B.eventId}/badge-provider`, {
          token: A.ownerToken,
          body: { provider: { provider: "fake" } },
        })
      ).status,
      404,
    ),
  "GET /api/badge-scans": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      noMarkers("badge scans", (await h.call("GET", "/api/badge-scans", { token })).text);
      assert.deepEqual((await h.call("GET", `/api/badge-scans?event=${B.eventId}`, { token })).json, []);
    }
  },
  "GET /api/secrets": async () => {
    const r = await h.call("GET", "/api/secrets", { token: A.ownerToken });
    assert.deepEqual(
      r.json.map((x: any) => x.name),
      ["pretix"],
    );
    assert.ok(!r.text.includes("tok-"), "secret values are never returned");
    noMarkers("secrets", r.text);
  },
  "PUT /api/secrets/:name": async () => {
    assert.equal(
      (
        await h.call("PUT", "/api/secrets/pretix", {
          token: A.ownerToken,
          body: { value: "a-new", allowedHost: "pretix.example" },
        })
      ).status,
      200,
    );
    const b = await h.db.read(B.tenantId, (q) => q.query("select updated_by from tenant_secret where name = 'pretix'"));
    assert.ok(!String(b.rows[0].updated_by).includes(A.tenantId) && b.rows.length === 1, "B's secret untouched");
    assert.equal(
      (
        await h.call("PUT", "/api/secrets/pretix", {
          token: A.deviceKey,
          body: { value: "x", allowedHost: "pretix.example" },
        })
      ).status,
      403,
      "device keys cannot write secrets",
    );
  },
  "DELETE /api/secrets/:name": async () => {
    assert.equal((await h.call("DELETE", "/api/secrets/nope", { token: A.ownerToken })).status, 404);
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from tenant_secret"))).rows[0].n,
      1,
    );
  },
  "POST /api/badge-scans/:id/resolve": async () =>
    assert.equal(
      (await h.call("POST", `/api/badge-scans/${B.sync.scanId}/resolve`, { token: A.deviceKey })).status,
      404,
    ),
  // ---------- billing, entitlements, privacy, follow-up, dashboard, setup ----------
  "GET /api/auth/config": async () => noMarkers("auth config", (await h.call("GET", "/api/auth/config")).text),
  "GET /api/billing/catalogue": async () =>
    noMarkers("catalogue", (await h.call("GET", "/api/billing/catalogue", { token: A.ownerToken })).text),
  "GET /api/entitlements": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/entitlements?event=${B.eventId}`, { token })).status, 404);
    noMarkers(
      "entitlements",
      (await h.call("GET", `/api/entitlements?event=${A.eventId}`, { token: A.deviceKey })).text,
    );
  },
  "GET /api/billing": async () => {
    const r = await h.call("GET", "/api/billing", { token: A.ownerToken });
    assert.ok((r.json.licences as any[]).some((l) => l.id === ACore.licenceId));
    noMarkers("billing", r.text);
  },
  "GET /api/billing/usage": async () =>
    noMarkers("usage", (await h.call("GET", "/api/billing/usage", { token: A.ownerToken })).text),
  "POST /api/billing/checkout": async () => {
    assert.equal(
      (
        await h.call("POST", "/api/billing/checkout", {
          token: A.ownerToken,
          body: { plan: "event_s", eventId: B.eventId },
        })
      ).status,
      404,
      "B's event",
    );
    const before = (await h.call("GET", "/api/billing", { token: B.ownerToken })).json.licences.length;
    assert.equal((await h.call("GET", "/api/billing", { token: B.ownerToken })).json.licences.length, before);
  },
  "POST /api/billing/portal": async () => {
    const r = await h.call("POST", "/api/billing/portal", { token: A.ownerToken });
    assert.equal(r.status, 200);
    const cust = stripe.calls.filter((c) => c.path === "/v1/billing_portal/sessions").pop()!.form.customer;
    const aCust = (await h.db.read(A.tenantId, (q) => q.query("select stripe_customer_id from billing_account")))
      .rows[0].stripe_customer_id;
    assert.equal(cust, aCust, "the portal session is for A's own customer");
  },
  "GET /api/billing/invoices": async () => {
    const r = await h.call("GET", "/api/billing/invoices", { token: A.ownerToken });
    assert.ok((r.json as any[]).some((i) => i.id === ACore.invoiceId));
    noMarkers("invoices", r.text);
  },
  "PUT /api/billing/licences/:id/seats/:userId": async () => {
    assert.equal(
      (
        await h.call("PUT", `/api/billing/licences/${B.core.licenceId}/seats/${ACore.ownerUserId}`, {
          token: A.ownerToken,
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.call("PUT", `/api/billing/licences/${ACore.licenceId}/seats/${B.core.ownerUserId}`, {
          token: A.ownerToken,
        })
      ).status,
      404,
      "B's user is not A's member",
    );
  },
  "DELETE /api/billing/licences/:id/seats/:userId": async () => {
    assert.equal(
      (
        await h.call("DELETE", `/api/billing/licences/${B.core.licenceId}/seats/${B.core.ownerUserId}`, {
          token: A.ownerToken,
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from seat_assignment"))).rows[0].n,
      1,
      "B's seat untouched",
    );
  },
  "POST /api/billing/licences/:id/reconcile": async () => {
    assert.equal(
      (await h.call("POST", `/api/billing/licences/${B.core.licenceId}/reconcile`, { token: A.ownerToken })).status,
      404,
    );
  },
  "POST /api/billing/licences/:id/seats/move": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/billing/licences/${B.core.licenceId}/seats/move`, {
          token: A.ownerToken,
          body: { from: B.core.ownerUserId, to: ACore.ownerUserId },
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from seat_assignment"))).rows[0].n,
      1,
      "B's seat untouched",
    );
  },
  "GET /u/:token": async () => {
    const msg = (await h.db.read(B.tenantId, (q) => q.query("select id from email_message limit 1"))).rows[0].id;
    // B's message id and tenant, signed with A's key: refused
    const forged = unsubscribeToken(tenantHashKey(TEST_HASH_SECRET, A.tenantId), B.tenantId, msg);
    assert.equal((await h.app.request(`/u/${forged}`)).status, 404);
  },
  "POST /u/:token": async () => {
    const msg = (await h.db.read(B.tenantId, (q) => q.query("select id from email_message limit 1"))).rows[0].id;
    const forged = unsubscribeToken(tenantHashKey(TEST_HASH_SECRET, A.tenantId), B.tenantId, msg);
    assert.equal((await h.app.request(`/u/${forged}`, { method: "POST" })).status, 404);
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from suppression where reason = 'unsubscribed'"),
        )
      ).rows[0].n,
      0,
      "nothing suppressed in B",
    );
  },
  "POST /api/billing/webhook": async () => {
    // a signed event naming tenant A but B's licence: RLS hides it, nothing changes in B
    const ev = stripe.event("checkout.session.expired", {
      id: B.core.sessionId,
      metadata: { tenant_id: A.tenantId, licence_id: B.core.licenceId },
    });
    const r = await h.app.request("/api/billing/webhook", {
      method: "POST",
      headers: { "stripe-signature": ev.signature },
      body: ev.body,
    });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).outcome, "ignored");
    assert.equal(
      (await h.call("GET", "/api/billing", { token: B.ownerToken })).json.licences.find(
        (l: any) => l.id === B.core.licenceId,
      ).status,
      "active",
    );
  },
  "GET /api/consent-notices": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      noMarkers("notices", (await h.call("GET", "/api/consent-notices?history=1", { token })).text);
  },
  "POST /api/consent-notices": async () => {
    const r = await h.call("POST", "/api/consent-notices", {
      token: A.ownerToken,
      body: { purpose: "marketing_email", language: "de", version: "Beta-v2", body: "A text" },
    });
    assert.equal(r.status, 201, "B's version label does not collide in A");
    assert.equal(
      (
        await h.call("POST", "/api/consent-notices", {
          token: A.deviceKey,
          body: { purpose: "marketing_email", language: "de", version: "x", body: "x" },
        })
      ).status,
      403,
    );
  },
  "GET /api/privacy/retention": async () =>
    noMarkers("retention", (await h.call("GET", "/api/privacy/retention", { token: A.ownerToken })).text),
  "PUT /api/privacy/retention": async () => {
    const rules = (await h.call("GET", "/api/privacy/retention", { token: A.ownerToken })).json.rules;
    assert.equal(
      (await h.call("PUT", "/api/privacy/retention", { token: A.ownerToken, body: { ...rules, cardImagesDays: 31 } }))
        .status,
      200,
    );
    const g = (await h.call("GET", "/api/privacy/retention", { token: B.ownerToken })).json;
    assert.deepEqual(
      [g.rules.cardImagesDays, g.pending?.rules.cardImagesDays],
      [90, 60],
      "B's policy (and its scheduled change) untouched",
    );
  },
  "POST /api/privacy/retention/run": async () => {
    const before = (
      await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from lead where erased_at is null"))
    ).rows[0].n;
    noMarkers("retention run", (await h.call("POST", "/api/privacy/retention/run", { token: A.ownerToken })).text);
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from lead where erased_at is null")))
        .rows[0].n,
      before,
    );
  },
  "POST /api/privacy/subjects/search": async () => {
    for (const body of [{ email: B.email }, { name: "Secret" }, { email: `gone-beta@erase.test` }]) {
      const r = await h.call("POST", "/api/privacy/subjects/search", { token: A.ownerToken, body });
      assert.deepEqual(r.json.matches, [], JSON.stringify(body));
    }
  },
  "POST /api/privacy/dsar": async () => {
    const v = { subject: { email: "bea@beta.example" }, verification: { method: "email_reply", reference: "probe" } };
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: A.ownerToken,
          body: { kind: "access", leadIds: [B.leadSynced], ...v },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.call("POST", "/api/privacy/dsar", {
          token: A.ownerToken,
          body: { kind: "erasure", leadIds: [B.leadSynced], confirm: "ERASE", ...v },
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select erased_at from lead where id = $1", [B.leadSynced]))).rows[0]
        .erased_at,
      null,
      "B's lead not erased",
    );
  },
  "GET /api/privacy/dsar": async () =>
    noMarkers("dsar list", (await h.call("GET", "/api/privacy/dsar", { token: A.ownerToken })).text),
  "GET /api/privacy/crm-erasures": async () => {
    noMarkers("crm erasures", (await h.call("GET", "/api/privacy/crm-erasures", { token: A.ownerToken })).text);
    assert.deepEqual(
      (await h.call("GET", `/api/privacy/crm-erasures?dsar=${B.core.dsarId}`, { token: A.ownerToken })).json,
      [],
    );
  },
  "POST /api/privacy/crm-erasures/:id/retry": async () =>
    assert.equal(
      (await h.call("POST", `/api/privacy/crm-erasures/${B.core.erasureId}/retry`, { token: A.ownerToken })).status,
      404,
    ),
  "GET /api/events/:id/follow-up-template": async () =>
    assert.equal(
      (await h.call("GET", `/api/events/${B.eventId}/follow-up-template`, { token: A.ownerToken })).status,
      404,
    ),
  "PUT /api/events/:id/follow-up-template": async () => {
    assert.equal(
      (
        await h.call("PUT", `/api/events/${B.eventId}/follow-up-template`, {
          token: A.ownerToken,
          body: {
            version: 1,
            template: {
              defaultLanguage: "en",
              fromName: "X",
              variants: [{ key: "a", language: "en", subject: "s", body: "b" }],
            },
          },
        })
      ).status,
      404,
    );
    const own = await h.call("PUT", `/api/events/${A.eventId}/follow-up-template`, {
      token: A.ownerToken,
      body: {
        version: 1,
        template: {
          defaultLanguage: "en",
          fromName: "X",
          variants: [{ key: "a", language: "en", subject: "s", body: "b" }],
          attachments: [{ assetId: B.core.assetId }],
        },
      },
    });
    assert.equal(own.status, 422, "B's attachment is unknown in A");
  },
  "GET /api/email-assets": async () =>
    noMarkers("assets", (await h.call("GET", "/api/email-assets", { token: A.ownerToken })).text),
  "POST /api/email-assets": async () => {
    const r = await h.call("POST", "/api/email-assets", {
      token: A.ownerToken,
      body: {
        filename: "a.pdf",
        contentType: "application/pdf",
        dataBase64: Buffer.from("%PDF-1.4 a").toString("base64"),
      },
    });
    assert.equal(r.status, 201);
    noMarkers("asset upload", r.text);
  },
  "DELETE /api/email-assets/:id": async () => {
    assert.equal((await h.call("DELETE", `/api/email-assets/${B.core.assetId}`, { token: A.ownerToken })).status, 404);
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from email_asset where id = $1", [B.core.assetId]),
        )
      ).rows[0].n,
      1,
    );
  },
  "POST /api/leads/:id/follow-up/preview": async () =>
    assert.equal(
      (await h.call("POST", `/api/leads/${B.leadSynced}/follow-up/preview`, { token: A.ownerToken })).status,
      404,
    ),
  "POST /api/leads/:id/follow-up": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/leads/${B.leadSynced}/follow-up`, {
          token: A.ownerToken,
          body: { idempotencyKey: "xt-attack-0001" },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from email_message where kind = 'followup'"),
        )
      ).rows[0].n,
      1,
      "no message for B",
    );
  },
  "GET /api/leads/:id/follow-up": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}/follow-up`, { token })).status, 404);
  },
  "GET /api/dashboard/leads": async () => {
    for (const token of [A.ownerToken, A.deviceKey]) {
      noMarkers(
        "grid",
        (await h.call("GET", "/api/dashboard/leads?limit=200", { token })).text
          .replaceAll(B.leadCollide, "")
          .replaceAll(B.sync.leadId, "")
          .replaceAll(B.v1.leadId, ""),
      );
      assert.deepEqual((await h.call("GET", `/api/dashboard/leads?event=${B.eventId}`, { token })).json, {
        total: 0,
        items: [],
      });
    }
  },
  "GET /api/leads/:id": async () => {
    for (const token of [A.ownerToken, A.deviceKey])
      assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}`, { token })).status, 404);
  },
  "GET /api/dashboard/analytics": async () => {
    noMarkers("analytics", (await h.call("GET", "/api/dashboard/analytics", { token: A.ownerToken })).text);
    assert.equal(
      (await h.call("GET", `/api/dashboard/analytics?event=${B.eventId}`, { token: A.ownerToken })).status,
      404,
    );
  },
  "GET /api/events/:id/setup": async () =>
    assert.equal((await h.call("GET", `/api/events/${B.eventId}/setup`, { token: A.ownerToken })).status, 404),
  "POST /api/events/:id/setup/skip-crm": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/events/${B.eventId}/setup/skip-crm`, {
          token: A.ownerToken,
          body: { skipped: true },
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select crm_skipped from setup_state"))).rows[0].crm_skipped,
      false,
    );
  },
  "POST /api/events/:id/setup/test-lead": async () =>
    assert.equal(
      (await h.call("POST", `/api/events/${B.eventId}/setup/test-lead`, { token: A.ownerToken })).status,
      404,
    ),
  "PATCH /api/events/:id": async () => {
    assert.equal(
      (await h.call("PATCH", `/api/events/${B.eventId}`, { token: A.ownerToken, body: { name: "hijack" } })).status,
      404,
    );
    assert.equal((await h.call("GET", `/api/events/${B.eventId}`, { token: B.ownerToken })).json.name, "Beta Messe");
    // the rating setting of B's event cannot be switched off or rescaled from A (console and /v1)
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${B.eventId}`, {
          token: A.ownerToken,
          body: { rating: { enabled: false, scale: "abc" } },
        })
      ).status,
      404,
    );
    assert.equal(
      (
        await h.call("PATCH", `/v1/events/${B.eventId}`, {
          token: A.ownerToken,
          body: { rating: { enabled: false, scale: "abc" } },
        })
      ).status,
      404,
    );
    const rb = (await h.call("GET", `/api/events/${B.eventId}`, { token: B.ownerToken })).json.rating;
    assert.deepEqual([rb.enabled, rb.scale], [true, "hot_warm_cold"]);
  },
  "PUT /api/events/:id/questionnaire": async () =>
    assert.equal(
      (
        await h.call("PUT", `/api/events/${B.eventId}/questionnaire`, {
          token: A.ownerToken,
          body: { questionnaire: { id: "q", title: "t", questions: [] } },
        })
      ).status,
      404,
    ),
  "POST /api/events/:id/clone": async () => {
    assert.equal(
      (
        await h.call("POST", `/api/events/${B.eventId}/clone`, {
          token: A.ownerToken,
          body: { slug: "stolen", name: "Stolen" },
        })
      ).status,
      404,
    );
    assert.equal(
      (await h.call("GET", "/api/events", { token: A.ownerToken })).json.some((e: any) => e.slug === "stolen"),
      false,
    );
  },
  "DELETE /api/members/:userId": async () => {
    assert.equal((await h.call("DELETE", `/api/members/${B.core.ownerUserId}`, { token: A.ownerToken })).status, 404);
    assert.equal((await h.call("GET", "/api/tenant", { token: B.ownerToken })).status, 200, "B's owner keeps access");
  },
  // @relation(US-417, scope=range_start)
  // A member's hand-over across workspaces sees and moves nothing
  "GET /api/members/:userId/handover-preview": async () => {
    const r = await h.call("GET", `/api/members/${B.core.ownerUserId}/handover-preview?event=${B.eventId}`, {
      token: A.ownerToken,
    });
    assert.notEqual(r.status, 500);
    if (r.status === 200) assert.equal(r.json.total, 0);
  },
  // @relation(US-417, scope=range_end)
  // @relation(US-352, scope=range_start)
  // Another workspace's report, PDF and fair cost: 404, nothing read, nothing changed
  "GET /api/events/:id/report": async () =>
    assert.equal((await h.call("GET", `/api/events/${B.eventId}/report`, { token: A.ownerToken })).status, 404),
  // @relation(US-352, scope=range_end)
  "GET /api/events/:id/report.pdf": async () =>
    assert.equal((await h.call("GET", `/api/events/${B.eventId}/report.pdf`, { token: A.ownerToken })).status, 404),
  "PUT /api/events/:id/report/cost": async () => {
    assert.equal(
      (await h.call("PUT", `/api/events/${B.eventId}/report/cost`, { token: A.ownerToken, body: { total: 1 } })).status,
      404,
    );
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select total_cents from event_cost where event_id = $1", [B.eventId]),
        )
      ).rows[0]?.total_cents,
      "100000",
    );
  },
  "POST /api/members/:userId/handover": async () => {
    const before = (
      await h.db.read(B.tenantId, (q) =>
        q.query("select count(*)::int as n from lead where owner_user_id = $1", [B.core.ownerUserId]),
      )
    ).rows[0].n;
    const r = await h.call("POST", `/api/members/${B.core.ownerUserId}/handover`, {
      token: A.ownerToken,
      body: { toUserId: randomUUID(), eventId: null },
    });
    assert.notEqual(r.status, 500);
    if (r.status === 200) assert.equal(r.json.moved, 0);
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from lead where owner_user_id = $1", [B.core.ownerUserId]),
        )
      ).rows[0].n,
      before,
    );
  },
  "GET /api/handover/former-owners": async () =>
    noMarkers("former owners", (await h.call("GET", "/api/handover/former-owners", { token: A.ownerToken })).text),
  // @relation(US-248, scope=range_start)
  // Own profile, contact buttons, call-note promises and tasks
  "PUT /api/me/profile": async () => {
    assert.equal(
      (await h.call("PUT", "/api/me/profile", { token: A.ownerToken, body: { phone: "+4915100000001" } })).status,
      200,
    );
    assert.ok(
      !(await h.call("GET", `/api/sync/team-members?event=${B.eventId}`, { token: B.ownerToken })).text.includes(
        "+4915100000001",
      ),
    );
  },
  // @relation(US-248, scope=range_end)
  "GET /api/me/profile": async () =>
    noMarkers("profile", (await h.call("GET", "/api/me/profile", { token: A.ownerToken })).text),
  "GET /api/workspace/contact-buttons": async () =>
    noMarkers("contact buttons", (await h.call("GET", "/api/workspace/contact-buttons", { token: A.ownerToken })).text),
  "PUT /api/workspace/contact-buttons": async () => {
    assert.equal(
      (await h.call("PUT", "/api/workspace/contact-buttons", { token: A.ownerToken, body: { buttons: ["whatsapp"] } }))
        .status,
      200,
    );
    assert.deepEqual(
      (await h.call("GET", "/api/workspace/contact-buttons", { token: B.ownerToken })).json.buttons,
      ["phone", "teams"],
      "B's setting unchanged",
    );
    await h.call("PUT", "/api/workspace/contact-buttons", {
      token: A.ownerToken,
      body: { buttons: ["phone", "teams"] },
    });
  },
  "POST /api/notes/promises": async () =>
    assert.equal(
      (
        await h.call("POST", "/api/notes/promises", {
          token: A.ownerToken,
          body: { leadId: B.leadSynced, text: "send the offer" },
        })
      ).status,
      404,
    ),
  "POST /api/leads/:id/tasks": async () => {
    assert.equal(
      (await h.call("POST", `/api/leads/${B.leadSynced}/tasks`, { token: A.ownerToken, body: { text: "hijack" } }))
        .status,
      404,
    );
    assert.equal(
      (await h.db.read(B.tenantId, (q) => q.query("select count(*)::int as n from lead_task where text = 'hijack'")))
        .rows[0].n,
      0,
    );
  },
  "GET /api/leads/:id/tasks": async () =>
    assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}/tasks`, { token: A.ownerToken })).status, 404),
  // @relation(US-346, scope=range_start)
  // AI follow-up drafts
  "GET /api/leads/:id/drafts": async () =>
    assert.equal((await h.call("GET", `/api/leads/${B.leadSynced}/drafts`, { token: A.ownerToken })).status, 404),
  // @relation(US-346, scope=range_end)
  "POST /api/leads/:id/drafts": async () => {
    assert.equal(
      (await h.call("POST", `/api/leads/${B.leadSynced}/drafts`, { token: A.ownerToken, body: {} })).status,
      404,
    );
    assert.equal(
      (await h.call("POST", `/v1/leads/${B.leadSynced}/drafts`, { token: A.ownerToken, body: {} })).status,
      404,
    );
  },
  "POST /api/leads/:id/drafts/:draftId/sent": async () => {
    const d = (
      await h.db.read(B.tenantId, (q) =>
        q.query("select id from followup_draft where tenant_id = $1 limit 1", [B.tenantId]),
      )
    ).rows[0].id;
    assert.equal(
      (await h.call("POST", `/api/leads/${B.leadSynced}/drafts/${d}/sent`, { token: A.ownerToken, body: {} })).status,
      404,
    );
    assert.equal(
      (await h.call("POST", `/v1/leads/${B.leadSynced}/drafts/${d}/sent`, { token: A.ownerToken, body: {} })).status,
      404,
    );
    assert.equal(
      (
        await h.db.read(B.tenantId, (q) =>
          q.query("select count(*)::int as n from followup_draft where id = $1 and sent_at is not null", [d]),
        )
      ).rows[0].n,
      0,
    );
  },
  "POST /v1/leads/:leadId/drafts": async () =>
    assert.equal(
      (await h.call("POST", `/v1/leads/${B.leadSynced}/drafts`, { token: A.ownerToken, body: {} })).status,
      404,
    ),
  "POST /v1/leads/:leadId/drafts/:draftId/sent": async () =>
    assert.equal(
      (await h.call("POST", `/v1/leads/${B.leadSynced}/drafts/${randomUUID()}/sent`, { token: A.ownerToken, body: {} }))
        .status,
      404,
    ),
  "GET /api/workspace/draft-settings": async () =>
    noMarkers("draft settings", (await h.call("GET", "/api/workspace/draft-settings", { token: A.ownerToken })).text),
  "PUT /api/workspace/draft-settings": async () => {
    assert.equal(
      (await h.call("PUT", "/api/workspace/draft-settings", { token: A.ownerToken, body: { aiNote: true } })).status,
      200,
    );
    assert.equal(
      (await h.call("GET", "/api/workspace/draft-settings", { token: B.ownerToken })).json.aiNote,
      false,
      "B's setting unchanged",
    );
    await h.call("PUT", "/api/workspace/draft-settings", { token: A.ownerToken, body: { aiNote: false } });
  },
  // ---------- public API /v1, webhooks, exports, OAuth ----------
  ...mailProbes(
    () => h,
    () => ({ A, B: { ...B, mail: B.core.mail, followUpLead: B.core.followUpLead } }),
    (label, text) => noMarkers(label, text.replaceAll(B.leadCollide, "")),
  ),
  ...identityProbes(
    () => h,
    () => ({ A: { ...A, identity: WId.A }, B: { ...B, identity: WId.B } }),
    noMarkers,
  ),
  ...crmProbes(
    () => h,
    () => ({ A: { ...A, crm: WCrm.A }, B: { ...B, crm: WCrm.B } }),
    noMarkers,
  ),
  ...v1Probes(
    () => h,
    () => ({ A, B }),
    (label, text) =>
      noMarkers(label, text.replaceAll(B.leadCollide, "").replaceAll(B.sync.leadId, "").replaceAll(B.v1.leadId, "")),
  ),
  ...setupImportProbes(
    () => h,
    () => ({ A, B, ...WImp }),
    noMarkers,
  ),
  ...officeProbes(
    () => h,
    () => ({ A, B }),
    (label, text) => noMarkers(label, text.replaceAll(B.sync.leadId, "").replaceAll(B.v1.leadId, "")),
  ),
  ...brandingProbes(
    () => h,
    () => ({ A: { ...A, brand: WB.A }, B: { ...B, brand: WB.B } }),
    (label, text) => noMarkers(label, text.replaceAll(B.leadCollide, "")),
  ),
  ...photoProbes(
    () => h,
    () => ({ A: { ...A, photo: WP.A }, B: { ...B, photo: WP.B } }),
    (label, text) => noMarkers(label, text.replaceAll(B.leadCollide, "")),
  ),
  ...teamsProbes(
    () => h,
    () => ({ A: { ...A, teams: WT.A }, B: { ...B, teams: WT.B } }),
    noMarkers,
  ),
  ...pushAccountsProbes(
    () => h,
    () => ({ A: { ...A, pa: WPA.A }, B: { ...B, pa: WPA.B } }),
    (label, text) => noMarkers(label, text.replaceAll(B.leadCollide, "")),
  ),
  // (the ids above are A's own rows: the /api, sync and /v1 collision probes create them on purpose)
};

// each /v1 operation that stands for a console route runs that route's probe through /v1 (the
// probe's calls of the console route are sent to the /v1 operation instead; it must reach it at least once).
for (const b of consoleBridges()) {
  const [cm, cpath] = b.console.split(" ") as [string, string];
  const v1Key = `${b.method.toUpperCase()} ${b.path.replace(/\{(\w+)\}/g, ":$1")}`;
  const re = new RegExp(`^${cpath.replace(/:\w+/g, "([^/?]+)")}(\\?.*)?$`);
  PROBES[v1Key] = async (ctx) => {
    const base = PROBES[b.console];
    assert.ok(base, `a probe for ${b.console}`);
    const orig = h.call;
    let hits = 0;
    h.call = (async (method: string, path: string, o?: Parameters<Harness["call"]>[2]) => {
      const m = method === cm ? re.exec(path) : null;
      if (!m) return orig(method, path, o);
      hits++;
      let i = 0;
      // the probe publishes a fixed version label once: the /v1 run publishes its own label
      const body =
        b.operationId === "publishConsentNotice" && o?.body && typeof o.body === "object"
          ? { ...(o.body as object), version: `${(o.body as { version: string }).version}-v1` }
          : o?.body;
      const r = await orig(method, b.path.replace(/\{\w+\}/g, () => m[++i]!) + (m[m.length - 1] ?? ""), {
        ...o,
        ...(body !== undefined ? { body } : {}),
      });
      // documented: a console 400 (a rule beyond the schema) is a 422 rule_violation on /v1
      return r.status === 422 && r.json?.code === "rule_violation" ? { ...r, status: 400 } : r;
    }) as Harness["call"];
    try {
      await base(ctx);
    } finally {
      h.call = orig;
    }
    assert.ok(hits > 0, `the probe of ${b.console} ran through ${v1Key}`);
  };
}

// @relation(TST-070, REQ-NF-043, scope=range_start)
describe("API: every route x foreign tenant", () => {
  test("route inventory: every registered route has an isolation probe", () => {
    const routes = [
      ...new Set(h.app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method} ${r.path}`)),
    ].sort();
    const missing = routes.filter((r) => !PROBES[r]);
    assert.deepEqual(missing, [], `routes without a cross-tenant probe: ${missing.join(", ")}`);
    assert.deepEqual(
      Object.keys(PROBES).filter((p) => !routes.includes(p)),
      [],
      "probes for routes that no longer exist",
    );
  });
  // @relation(TST-070, scope=range_start)
  for (const route of Object.keys(PROBES)) test(`${route}`, () => PROBES[route]!({ route }));
  // @relation(TST-070, scope=range_end)
});
// @relation(TST-070, REQ-NF-043, scope=range_end)

// @relation(TST-070, REQ-NF-043, scope=range_start)
// ---------------------------------------------------------------- 3. jobs
test("a job with tenant A's id cannot act on tenant B's lead", async () => {
  const beforeB = h.fakeCrm(B.tenantId).contacts.size;
  const beforeA = h.fakeCrm(A.tenantId).contacts.size;
  await h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    h.jobs.enqueue(tx.client, "crm.push", { tenantId: A.tenantId, leadId: B.leadDraft, traceId: "t" }),
  );
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(h.fakeCrm(B.tenantId).contacts.size, beforeB);
  assert.equal(h.fakeCrm(A.tenantId).contacts.size, beforeA);
  const s = await h.db.read(B.tenantId, (q) =>
    q.query("select status from lead_sync where lead_id = $1", [B.leadDraft]),
  );
  assert.equal(s.rows[0].status, "pending");
  await assert.rejects(
    h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      h.jobs.enqueue(tx.client, "crm.push", { tenantId: A.tenantId, leadId: "x@y.de with space" }),
    ),
    /no PII/,
  );
});
// @relation(TST-070, REQ-NF-043, scope=range_end)
