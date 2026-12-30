// @relation(REQ-NF-043, REQ-F-002, REQ-F-061, REQ-F-063, REQ-F-064, REQ-F-066, REQ-F-071, TST-038, scope=file)
// Security and correctness guards of CRM connections, review, exports and erasure, end to end
// (API + Postgres + worker).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, logLines, OAUTH, type Harness } from "../helpers/harness.ts";
import { HubSpotSimulator } from "@leadfair/connector-hubspot/simulator";
import { SalesforceSimulator } from "@leadfair/connector-salesforce/simulator";
import { CRM_PII_TABLES, eraseLeadCrmData } from "../../apps/api/src/crm/erasure.ts";
import { PII_PLAN } from "../../apps/api/src/privacy/pii.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const mk = async (ws: { ownerToken: string }, role: string, scopes: string[] | null) => {
  const email = `${role}-${randomUUID().slice(0, 6)}@probe.test`;
  assert.equal(
    (await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role, eventScopes: scopes } })).status,
    201,
  );
  return h.login(email, false);
};
const tokensOf = (sim: HubSpotSimulator) => [
  ...(sim as unknown as { accessTokens: Set<string>; refreshTokens: Set<string> }).accessTokens,
  ...(sim as unknown as { refreshTokens: Set<string> }).refreshTokens,
];
const syncOf = async (token: string, id: string) =>
  ((await h.call("GET", "/api/leads", { token })).json as any[]).find((l) => l.id === id)?.sync;

// @relation(REQ-F-002, US-337, scope=range_start)
test("a failing HubSpot token call never leaks a token into responses, lastError, the error queue, sync log, audit or logs", async () => {
  const ws = await h.workspace("Leak");
  const sim = new HubSpotSimulator({ clientId: OAUTH.hubspot.clientId, clientSecret: OAUTH.hubspot.clientSecret });
  const orig = sim.fetch;
  let failInfo = true;
  sim.fetch = async (url, init) =>
    failInfo && /\/(account-info|oauth\/v1\/access-tokens)\//.test(String(url))
      ? new Response(JSON.stringify({ message: "upstream" }), { status: 503 })
      : orig(url, init);
  h.sims.hubspot.push(sim);
  const start = await h.call("POST", "/api/integrations", {
    token: ws.ownerToken,
    body: { kind: "hubspot", auth: "oauth" },
  });
  const done = await h.call("POST", "/api/integrations/oauth/complete", {
    token: ws.ownerToken,
    body: { state: start.json.state, code: sim.issueCode() },
  });
  assert.notEqual(done.status, 200);
  const list = await h.call("GET", "/api/integrations", { token: ws.ownerToken });
  for (const t of tokensOf(sim)) assert.ok(!done.text.includes(t) && !list.text.includes(t), "token in API output");
  // now a working connection; then the token refresh path fails on the token-info call
  failInfo = false;
  const { sim: sim2 } = await h.connectHubSpot(ws);
  const orig2 = sim2.fetch;
  sim2.fetch = async (url, init) =>
    /\/(account-info|oauth\/v1\/access-tokens)\//.test(String(url))
      ? new Response(JSON.stringify({ message: "upstream" }), { status: 503 })
      : orig2(url, init);
  sim2.expireToken();
  const lead = h.lead(ws.eventId, {
    contact: {
      firstName: "Tok",
      lastName: "Leak",
      email: `tok-${randomUUID().slice(0, 4)}@leak.test`,
      company: "Leak AG",
    },
  });
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  // A refused token refresh is an outage signal: the lead waits with a reason, no red row
  await h.until(
    async () =>
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select 1 from sync_attempt where lead_id = $1 and message like '%retrying%'", [lead.id]),
        )
      ).rowCount,
    30_000,
  );
  const viewer = await mk(ws, "viewer", [ws.eventId]);
  const outputs = [
    (await h.call("GET", "/api/leads", { token: viewer })).text,
    (await h.call("GET", "/api/leads", { token: ws.deviceKey })).text,
    (await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).text,
    (await h.call("GET", `/api/leads/${lead.id}/log`, { token: ws.ownerToken })).text,
    (await h.call("GET", "/api/audit?limit=1000", { token: ws.ownerToken })).text,
    (await h.call("GET", "/api/integrations", { token: ws.ownerToken })).text,
    logLines.join("\n"),
  ];
  const rows = await h.db.read(ws.tenantId, (q) =>
    q.query(
      "select (select string_agg(coalesce(reason,'') || coalesce(error_detail::text,''), ' ') from lead_sync) || (select string_agg(message, ' ') from sync_attempt) || (select string_agg(coalesce(last_error,''), ' ') from integration) as t",
    ),
  );
  outputs.push(String(rows.rows[0].t));
  for (const t of tokensOf(sim2))
    for (const o of outputs) assert.ok(!o.includes(t), `token ${t.slice(0, 8)}... leaked`);
  const viewerSync = await syncOf(viewer, lead.id);
  assert.ok(
    !/hubspot|https?:|\/oauth|\/crm\//i.test(viewerSync.reason),
    `viewers see a generic reason: ${viewerSync.reason}`,
  );
});
// @relation(REQ-F-002, US-337, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("a Salesforce token response pointing to a foreign host is refused; nothing is sent there", async () => {
  const ws = await h.workspace("Ssrf");
  const sim = new SalesforceSimulator({
    clientId: OAUTH.salesforce.clientId,
    clientSecret: OAUTH.salesforce.clientSecret,
    instanceUrl: `https://orgx-${randomUUID().slice(0, 6)}.my.salesforce.com`,
    externalIdField: "Leadfair_Id__c",
  });
  const orig = sim.fetch;
  sim.fetch = async (url, init) => {
    const r = await orig(url, init);
    if (!String(url).includes("/services/oauth2/token")) return r;
    const j: any = await r.json();
    j.instance_url = "http://169.254.169.254/latest/meta-data#";
    return new Response(JSON.stringify(j), { status: r.status, headers: { "content-type": "application/json" } });
  };
  h.sims.salesforce.push(sim);
  const sent: string[] = [];
  const routerFetch = h.sims.fetch;
  h.sims.fetch = async (url, init) => (sent.push(String(url)), routerFetch(url, init));
  try {
    const start = await h.call("POST", "/api/integrations", {
      token: ws.ownerToken,
      body: { kind: "salesforce", auth: "oauth", loginUrl: "https://test.salesforce.com" },
    });
    const challenge = new URL(start.json.authorizeUrl).searchParams.get("code_challenge")!;
    const done = await h.call("POST", "/api/integrations/oauth/complete", {
      token: ws.ownerToken,
      body: { state: start.json.state, code: sim.issueCode(challenge) },
    });
    assert.equal(done.status, 400, done.text);
    assert.ok(!sent.some((u) => u.includes("169.254")), "no request to the foreign host");
  } finally {
    h.sims.fetch = routerFetch;
  }
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("loginUrl accepts only Salesforce login and My Domain hosts", async () => {
  const ws = await h.workspace("Login");
  for (const u of [
    "https://attacker-site.force.com",
    "https://x.secure.force.com",
    "https://salesforce.com",
    "https://evil.com/.salesforce.com",
    "https://a.salesforce.com.evil.com",
    "http://test.salesforce.com",
  ]) {
    assert.equal(
      (
        await h.call("POST", "/api/integrations", {
          token: ws.ownerToken,
          body: { kind: "salesforce", auth: "oauth", loginUrl: u },
        })
      ).status,
      400,
      u,
    );
  }
  assert.equal(
    (
      await h.call("POST", "/api/integrations", {
        token: ws.ownerToken,
        body: { kind: "salesforce", auth: "oauth", loginUrl: "https://acme.my.salesforce.com" },
      })
    ).status,
    201,
  );
});
// @relation(REQ-F-002, scope=range_end)

// @relation(TST-038, REQ-F-071, REQ-NF-043, scope=range_start)
test("a local-dedupe item shows no personal data of events outside the reviewer's scope, and only in-scope reviewers can merge", async () => {
  const ws = await h.workspace("XEvent");
  const q = (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json.questionnaire;
  const ev2 = (
    await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: { slug: "secret", name: "Secret", questionnaire: q },
    })
  ).json.id;
  const l1 = h.lead(ws.eventId, {
    contact: {
      firstName: "Vera",
      lastName: "Geheim",
      email: "vera.private@home.test",
      company: "Geheim GmbH",
      mobile: "+49 170 9999999",
      jobTitle: "CEO",
    },
  });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  await h.until(async () => (await syncOf(ws.ownerToken, l1.id))?.status === "synced");
  const l2 = h.lead(ev2, { contact: { firstName: "Vera", lastName: "Geheim", company: "Other AG" } });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  const rev = await mk(ws, "reviewer", [ev2]);
  const item = await h.until(async () =>
    ((await h.call("GET", "/api/review-items?type=dedupe_local", { token: rev })).json as any[]).find(
      (i) => i.leadId === l2.id,
    ),
  );
  const shown = JSON.stringify(item.proposal.candidates);
  for (const secret of ["vera.private@home.test", "9999999", "CEO", "Geheim GmbH"])
    assert.ok(!shown.includes(secret), `leaked ${secret}`);
  assert.equal(item.proposal.candidates[0].outOfScope, true);
  assert.ok(item.proposal.candidates[0].score > 0, "score and levels stay visible");
  assert.equal(
    (await h.call("GET", `/api/review-items/${item.id}`, { token: rev })).text.includes("vera.private"),
    false,
  );
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${item.id}/decision`, {
        token: rev,
        body: { decision: "merge", fieldChoices: ["email"] },
      })
    ).status,
    403,
  );
  const owner = await h.call("GET", `/api/review-items/${item.id}`, { token: ws.ownerToken });
  assert.ok(owner.text.includes("vera.private@home.test"), "tenant-wide roles see the candidate");
  assert.equal(
    (
      await h.call("POST", `/api/review-items/${item.id}/decision`, {
        token: ws.ownerToken,
        body: { decision: "merge" },
      })
    ).status,
    200,
  );
});
// @relation(TST-038, REQ-F-071, REQ-NF-043, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("a replaced connection is revoked and its sealed tokens are removed", async () => {
  const ws = await h.workspace("Replace");
  const first = await h.connectHubSpot(ws);
  const oldRefresh = [...(first.sim as unknown as { refreshTokens: Set<string> }).refreshTokens];
  await h.connectHubSpot(ws);
  const row = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select status, secret from integration where id = $1", [first.integrationId]),
    )
  ).rows[0];
  assert.equal(row.status, "disconnected");
  assert.equal(row.secret, null);
  for (const t of oldRefresh) assert.equal(first.sim.owns(t), false, "refresh token revoked at HubSpot");
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("another admin cannot burn my OAuth state; expired states are purged", async () => {
  const ws = await h.workspace("Burn");
  const start = await h.call("POST", "/api/integrations", {
    token: ws.ownerToken,
    body: { kind: "hubspot", auth: "oauth" },
  });
  const adminEmail = `admin-${randomUUID().slice(0, 6)}@burn.test`;
  await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: adminEmail, role: "admin" } });
  assert.equal(
    (
      await h.call("POST", "/api/integrations/oauth/complete", {
        token: await h.login(adminEmail),
        body: { state: start.json.state, code: "x" },
      })
    ).status,
    403,
  );
  const sim = new HubSpotSimulator({ clientId: OAUTH.hubspot.clientId, clientSecret: OAUTH.hubspot.clientSecret });
  h.sims.hubspot.push(sim);
  assert.equal(
    (
      await h.call("POST", "/api/integrations/oauth/complete", {
        token: ws.ownerToken,
        body: { state: start.json.state, code: sim.issueCode() },
      })
    ).status,
    200,
    "still usable by its owner",
  );
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "t" } }, async (tx) => {
    const i = (await tx.q("select id from integration limit 1")).rows[0].id;
    await tx.q(
      "insert into oauth_state (tenant_id, nonce_hash, integration_id, code_verifier, created_by, expires_at) values ($1, 'old', $2, '\\x00', 'x', now() - interval '2 hours')",
      [ws.tenantId, i],
    );
  });
  await h.call("POST", "/api/integrations", { token: ws.ownerToken, body: { kind: "hubspot", auth: "oauth" } });
  assert.equal(
    (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select count(*)::int as n from oauth_state where nonce_hash = 'old'"),
      )
    ).rows[0].n,
    0,
  );
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-071, scope=range_start)
test("review items of soft-deleted leads are not listed", async () => {
  const ws = await h.workspace("Deleted");
  const l1 = h.lead(ws.eventId, {
    contact: { firstName: "Del", lastName: "Eted", email: "del@deleted.test", company: "Del AG" },
  });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  await h.until(async () => (await syncOf(ws.ownerToken, l1.id))?.status === "synced");
  const l2 = h.lead(ws.eventId, { contact: { firstName: "Del", lastName: "Eted", company: "Other AG" } });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  const item = await h.until(async () =>
    ((await h.call("GET", "/api/review-items", { token: ws.ownerToken })).json as any[]).find(
      (i) => i.leadId === l2.id,
    ),
  );
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "t" } }, (tx) =>
    tx.q("update lead set deleted_at = now() where id = $1", [l2.id]),
  );
  assert.ok(
    !((await h.call("GET", "/api/review-items?status=all", { token: ws.ownerToken })).json as any[]).some(
      (i) => i.id === item.id,
    ),
  );
  assert.equal((await h.call("GET", `/api/review-items/${item.id}`, { token: ws.ownerToken })).status, 404);
});
// @relation(REQ-F-071, scope=range_end)

// @relation(REQ-F-066, scope=range_start)
test("exports drop answers of hidden questionnaire branches, like the CRM push", async () => {
  const ws = await h.workspace("Hidden");
  const l = h.lead(ws.eventId, { answers: { interest: ["Drives"], followup: "Offer", sw_users: 999 } }); // sw_users only shows for Software
  await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
  for (const p of ["/api/leads.csv", "/api/leads.vcf"])
    assert.ok(!(await h.call("GET", p, { token: ws.ownerToken })).text.includes("999"), p);
});
// @relation(REQ-F-066, scope=range_end)

// @relation(REQ-F-064, REQ-F-063, scope=range_start)
test("edit-and-retry: the corrected value reaches the CRM even after the person was written", async () => {
  const ws = await h.workspace("Edit");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  let failNote = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/notes" && failNote ? ((failNote = false), "error400") : undefined);
  const lead = h.lead(ws.eventId, {
    contact: {
      firstName: "Ed",
      lastName: "Itor",
      email: "wrong@edit.test",
      company: "Edit AG",
      jobTitle: "Wrong Title",
    },
  });
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  await h.until(async () =>
    ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).some(
      (e) => e.leadId === lead.id,
    ),
  );
  assert.equal(sim.list("contacts").length, 1, "the person was written before the note failed");
  const r = await h.call("POST", `/api/sync-errors/${lead.id}/retry`, {
    token: ws.ownerToken,
    body: { contact: { jobTitle: "Right Title" } },
  });
  assert.equal(r.status, 200, r.text);
  await h.until(async () => (await syncOf(ws.ownerToken, lead.id))?.status === "synced");
  assert.equal(
    sim.list("contacts")[0]!.properties.jobtitle,
    "Right Title",
    "the admin's edit overwrites the field they edited",
  );
  assert.equal(sim.list("contacts").length, 1);
  const local = (
    await h.db.read(ws.tenantId, (q) =>
      q.query("select c.fields from contact c join lead_entity e on e.contact_id = c.id where e.lead_id = $1", [
        lead.id,
      ]),
    )
  ).rows[0].fields;
  assert.equal(local.jobTitle, "Right Title", "and the local contact");
});
// @relation(REQ-F-064, REQ-F-063, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a human link decision is bound to the contact it was made on; after an edit it no longer applies", async () => {
  const ws = await h.workspace("Basis");
  const { sim } = await h.connectHubSpot(ws, { externalIdProperty: true });
  const t = sim.registerToken(`seed-${randomUUID()}`);
  const other = await sim.fetch("https://api.hubapi.com/crm/v3/objects/contacts", {
    method: "POST",
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
    body: JSON.stringify({ properties: { firstname: "Someone", lastname: "Else", email: "else@basis.test" } }),
  });
  const otherId = String(((await other.json()) as { id: string }).id);
  let failNote = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/notes" && failNote ? ((failNote = false), "error400") : undefined);
  const lead = h.lead(ws.eventId, {
    contact: { firstName: "Bas", lastName: "Is", email: "bas@basis.test", company: "Basis AG" },
  });
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  await h.until(async () =>
    ((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).some(
      (e) => e.leadId === lead.id,
    ),
  );
  const mine = sim.list("contacts").find((c) => c.properties.email === "bas@basis.test")!.id;
  // A decision made on the old contact data: "this is record X"
  const { contactBasis } = await import("../../apps/api/src/jobs/pipeline.ts");
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "t" } }, async (tx) => {
    const i = (await tx.q("select integration_key from lead_sync where lead_id = $1", [lead.id])).rows[0]
      .integration_key;
    await tx.q(
      "insert into match_decision (tenant_id, lead_id, source, role, integration_key, candidate, decided_by, decision, actor, basis) values ($1, $2, 'crm', 'person', $3, $4, 'human', 'link', 'user:x', $5)",
      [ws.tenantId, lead.id, i, { object: "contacts", id: otherId }, contactBasis(lead.contact)],
    );
  });
  await h.call("POST", `/api/sync-errors/${lead.id}/retry`, {
    token: ws.ownerToken,
    body: { contact: { jobTitle: "Edited" } },
  });
  const s = await h.until(async () => {
    const x = await syncOf(ws.ownerToken, lead.id);
    return x?.status === "synced" ? x : null;
  });
  assert.equal(s.crmId, mine, "the stale decision was ignored");
  assert.equal(
    sim.list("contacts").find((c) => c.id === otherId)!.properties.jobtitle,
    undefined,
    "record X untouched",
  );
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-004, scope=range_start)
test("a mapping that failed its dry-run is never used: leads wait", async () => {
  const ws = await h.workspace("Draft");
  const { sim, integrationId } = await h.connectSalesforce(ws);
  await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "t" } }, (tx) =>
    tx.q("update crm_mapping set status = 'draft' where integration_id = $1", [integrationId]),
  );
  const lead = h.lead(ws.eventId);
  await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
  await h.until(
    async () =>
      (await h.db.read(ws.tenantId, (q) => q.query("select reason from lead_sync where lead_id = $1", [lead.id])))
        .rows[0]?.reason === "waiting for an active CRM mapping",
  );
  assert.equal(sim.list("Lead").length, 0);
});
// @relation(REQ-F-004, scope=range_end)

// @relation(REQ-NF-043, scope=range_start)
test("erasure hook: a lead's CRM-side personal data copies are removed; every PII table is covered", async () => {
  const ws = await h.workspace("Erase");
  const l1 = h.lead(ws.eventId, {
    contact: { firstName: "Era", lastName: "Sure", email: "era@erase.test", company: "Erase AG" },
  });
  await h.call("PUT", `/api/leads/${l1.id}`, { token: ws.deviceKey, body: l1 });
  await h.until(async () => (await syncOf(ws.ownerToken, l1.id))?.status === "synced");
  const l2 = h.lead(ws.eventId, { contact: { firstName: "Era", lastName: "Sure", company: "Other GmbH" } });
  await h.call("PUT", `/api/leads/${l2.id}`, { token: ws.deviceKey, body: l2 });
  // wait for the CRM-side review too (the push of l2 takes a little longer than the local resolution)
  await h.until(
    async () =>
      ((await h.call("GET", "/api/review-items?type=dedupe_crm", { token: ws.ownerToken })).json as any[]).length >= 1,
  );
  const out: { contacts: number } = await h.db.command(
    { tenantId: ws.tenantId, actor: { type: "system", id: "erasure" } },
    (tx) => eraseLeadCrmData(tx, l1.id),
  );
  assert.ok(out.contacts >= 1);
  const left = await h.db.read(ws.tenantId, (q) =>
    q.query(
      "select (select count(*) from lead_entity where lead_id = $1)::int as le, (select count(*) from contact where fields::text like '%era@erase.test%')::int as c, (select count(*) from match_key where key like '%era@erase.test%')::int as mk, (select count(*) from review_item where proposal::text like '%era@erase.test%')::int as ri, (select count(*) from sync_attempt where lead_id = $1)::int as sa",
      [l1.id],
    ),
  );
  assert.deepEqual(left.rows[0], { le: 0, c: 0, mk: 0, ri: 0, sa: 0 });
  // every table with personal data is listed in the erasure plan
  const piiCols = await h.owner.query(
    "select distinct table_name from information_schema.columns where table_schema = 'public' and column_name in ('fields', 'proposal', 'contact', 'message', 'reason', 'key', 'name', 'candidate', 'schema', 'error_detail', 'notes', 'email', 'payload', 'lead_ids', 'url', 'description')",
  );
  // tables outside the CRM plan are classified in the full inventory (privacy/pii.ts, which merges
  // CRM_PII_PLAN); a "subject" table there is erased by eraseLead() and checked by tests/privacy/erasure.
  for (const t of piiCols.rows.map((r) => r.table_name as string))
    assert.ok(
      (CRM_PII_TABLES as readonly string[]).includes(t) ||
        t in PII_PLAN ||
        ["app_user", "audit_log", "schema_migrations"].includes(t),
      `${t} missing from CRM_PII_PLAN and PII_PLAN`,
    );
});
// @relation(REQ-NF-043, scope=range_end)
