// @relation(REQ-F-002, TST-002, TST-003, REQ-F-003, TST-004, REQ-F-004, TST-005, REQ-F-060, TST-029, REQ-F-062, REQ-F-063, scope=file)
// CRM connections end to end against simulated HubSpot portals and Salesforce orgs (SPEC-12):
// OAuth connect, discovery, encrypted token storage, central refresh, test round trip, the
// mapping API (templates, dry-run, activation), automatic push on completion, backfill on connect.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());

const leadsOf = async (token: string) => (await h.call("GET", "/api/leads", { token })).json as any[];
const syncedOf = async (token: string, id: string) =>
  h.until(async () => {
    const l = (await leadsOf(token)).find((x) => x.id === id);
    return l?.sync.status === "synced" ? l : null;
  });

describe("HubSpot (OAuth app)", () => {
  let ws: Awaited<ReturnType<Harness["workspace"]>>;
  let conn: Awaited<ReturnType<Harness["connectHubSpot"]>>;
  before(async () => {
    ws = await h.workspace("Hubco");
    conn = await h.connectHubSpot(ws, { externalIdProperty: false });
  });

  // @relation(TST-002, REQ-F-002, scope=range_start)
  test("OAuth connect: authorize URL, code exchange, discovery within 30 s, default mapping active", async () => {
    const u = new URL(conn.start.authorizeUrl);
    assert.equal(u.host, "app.hubspot.com");
    assert.equal(u.searchParams.get("state"), conn.start.state);
    assert.match(u.searchParams.get("scope")!, /crm\.objects\.companies\.write/);
    assert.equal(conn.done.integration.status, "active");
    assert.equal(conn.done.integration.accountId, "4242");
    assert.equal(conn.done.mapping.active, true);
    assert.ok(conn.done.discoveryMs < 30_000);
    assert.deepEqual(
      conn.done.externalIdProperty.map((x: any) => x.status),
      ["created", "created"],
      "the unique external-id property was created",
    );
    const schema = await h.call("GET", `/api/integrations/${conn.integrationId}/schema`, { token: ws.ownerToken });
    assert.equal(schema.status, 200);
    assert.ok(
      schema.json.objects.find((o: any) => o.name === "contacts").fields.some((f: any) => f.name === "leadfair_id"),
    );
  });
  // @relation(TST-002, REQ-F-002, scope=range_end)

  // @relation(REQ-F-002, scope=range_start)
  test("tokens are encrypted at rest with the tenant key and bound to their row", async () => {
    const row = (
      await h.db.read(ws.tenantId, (q) => q.query("select secret from integration where id = $1", [conn.integrationId]))
    ).rows[0];
    const raw = Buffer.from(row.secret).toString("latin1");
    assert.ok(!/hs-p\d+-(at|rt)-/.test(raw), "no plaintext token in the column");
    const set = await h.keyring.open<{ accessToken: string; refreshToken: string }>(
      ws.tenantId,
      "integration.secret",
      conn.integrationId,
      row.secret,
    );
    assert.match(set.accessToken, /^hs-p\d+-at-/);
    assert.ok(set.refreshToken);
    const other = await h.workspace("OtherKey");
    await assert.rejects(
      h.keyring.open(other.tenantId, "integration.secret", conn.integrationId, row.secret),
      "another tenant's key does not open it",
    );
    await assert.rejects(
      h.keyring.open(ws.tenantId, "integration.secret", "00000000-0000-4000-8000-000000000000", row.secret),
      "bound to the integration row (AAD)",
    );
    const list = await h.call("GET", "/api/integrations", { token: ws.ownerToken });
    assert.ok(!list.text.includes(set.accessToken) && !list.text.includes(set.refreshToken));
  });
  // @relation(REQ-F-002, scope=range_end)

  // @relation(TST-003, REQ-F-002, scope=range_start)
  test("connection test writes a record, reads it back and removes it", async () => {
    const r = await h.call("POST", `/api/integrations/${conn.integrationId}/test`, { token: ws.ownerToken });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.roundTrip.readBack, true);
    assert.equal(conn.sim.list("contacts").length, 0, "the test record was archived");
  });
  // @relation(TST-003, REQ-F-002, scope=range_end)

  // @relation(TST-029, REQ-F-060, REQ-F-062, scope=range_start)
  test("a completed lead is pushed: contact + company + association + note; latency recorded", async () => {
    const lead = h.lead(ws.eventId, {
      contact: {
        firstName: "Erika",
        lastName: "Mustermann",
        email: "erika@hubco.test",
        company: "Hubco GmbH",
        website: "https://www.hubco.test",
        phone: "0511 123456",
      },
    });
    assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead })).status, 200);
    const l = await syncedOf(ws.deviceKey, lead.id);
    const [contact] = conn.sim.list("contacts");
    const [company] = conn.sim.list("companies");
    assert.equal(l.sync.crmId, contact!.id);
    assert.equal(contact!.properties.phone, "+49511123456", "e164 transform");
    const ent = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select contact_id, organization_id from lead_entity where lead_id = $1", [lead.id]),
      )
    ).rows[0];
    assert.equal(contact!.properties.leadfair_id, ent.contact_id, "external id = local contact id");
    assert.equal(company!.properties.leadfair_id, ent.organization_id, "and local organization id");
    assert.equal(company!.properties.domain, "hubco.test");
    assert.ok(conn.sim.assoc.get(`contacts:${contact!.id}`)?.has(`companies:${company!.id}`));
    assert.match(
      conn.sim.notesOf(contact!.id)[0]!.properties.hs_note_body!,
      /Marketing email consent: not yet/,
      "booth consent without the DOI click",
    );
    const lat = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select ready_at, synced_at, calls, integration_key from sync_latency where lead_id = $1", [lead.id]),
      )
    ).rows[0];
    assert.ok(lat.synced_at >= lat.ready_at);
    assert.equal(lat.integration_key, conn.integrationId);
    assert.ok(lat.calls > 0);
  });
  // @relation(TST-029, REQ-F-060, REQ-F-062, scope=range_end)

  // @relation(REQ-F-061, REQ-F-063, scope=range_start)
  test("the same person at a second event: local auto-link, known CRM link, complement only", async () => {
    const ev2 = await h.call("POST", "/api/events", {
      token: ws.ownerToken,
      body: {
        slug: "second",
        name: "Hubco Zweitmesse",
        questionnaire: (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json.questionnaire,
      },
    });
    const lead = h.lead(ev2.json.id, {
      contact: {
        firstName: "Erika",
        lastName: "Mustermann",
        email: "ERIKA@hubco.test",
        company: "Hubco",
        jobTitle: "CTO",
      },
    });
    assert.equal((await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.ownerToken, body: lead })).status, 200);
    await syncedOf(ws.ownerToken, lead.id);
    assert.equal(conn.sim.list("contacts").length, 1, "no duplicate");
    assert.equal(conn.sim.list("companies").length, 1);
    const c = conn.sim.list("contacts")[0]!;
    assert.equal(c.properties.jobtitle, "CTO", "empty field filled");
    assert.equal(conn.sim.notesOf(c.id).length, 2, "one note per visit report");
    const log = (await h.call("GET", `/api/leads/${lead.id}/log`, { token: ws.ownerToken })).json as any[];
    assert.match(log.at(-1).msg, /match=auto known_link|match=auto/);
    const ents = await h.db.read(ws.tenantId, (q) =>
      q.query("select count(distinct contact_id)::int as n from lead_entity"),
    );
    assert.equal(ents.rows[0].n, 1, "both reports belong to one local contact");
  });
  // @relation(REQ-F-061, REQ-F-063, scope=range_end)

  // @relation(REQ-F-002, scope=range_start)
  test("an expired access token is refreshed centrally once; the push continues", async () => {
    conn.sim.expireToken();
    const lead = h.lead(ws.eventId, {
      contact: { firstName: "Max", lastName: "Refresh", email: "max@hubco.test", company: "Hubco GmbH" },
    });
    await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    await syncedOf(ws.deviceKey, lead.id);
    const audit = (
      await h.call("GET", `/api/audit?entity=integration&entityId=${conn.integrationId}`, { token: ws.ownerToken })
    ).json as any[];
    assert.ok(audit.some((a) => a.action === "integration.token_refreshed"));
  });
  // @relation(REQ-F-002, scope=range_end)

  // @relation(REQ-F-064, US-337, scope=range_start)
  // A revoked token is an outage signal, not a lead error. The lead
  // waits quietly (no red row); after 2 min one incident opens (tests/crm/outage.int.test.ts).
  test("a revoked app: refresh fails, the integration is marked, the lead waits outside the error queue", async () => {
    conn.sim.revokeAll();
    const lead = h.lead(ws.eventId, {
      contact: { firstName: "Rita", lastName: "Revoked", email: "rita@hubco.test", company: "Hubco GmbH" },
    });
    await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    const s = await h.until(
      async () =>
        (
          await h.db.read(ws.tenantId, (q) =>
            q.query("select status, reason from lead_sync where lead_id = $1 and reason is not null", [lead.id]),
          )
        ).rows[0],
    );
    assert.equal(s.status, "pending");
    assert.match(s.reason, /retrying automatically/);
    assert.equal(
      (await h.call("GET", `/api/integrations/${conn.integrationId}`, { token: ws.ownerToken })).json.status,
      "error",
    );
    assert.ok(
      !((await h.call("GET", "/api/sync-errors", { token: ws.ownerToken })).json as any[]).some(
        (e) => e.leadId === lead.id,
      ),
      "no red row",
    );
  });
  // @relation(REQ-F-064, US-337, scope=range_end)
});

describe("Salesforce (web-server flow with PKCE)", () => {
  // @relation(TST-002, TST-003, REQ-F-002, scope=range_start)
  test("Lead mode: connect, push creates Lead + Task in one Composite call", async () => {
    const ws = await h.workspace("Sfco");
    const conn = await h.connectSalesforce(ws);
    const u = new URL(conn.start.authorizeUrl);
    assert.equal(u.host, "test.salesforce.com");
    assert.equal(u.searchParams.get("code_challenge_method"), "S256");
    assert.equal(conn.done.integration.accountId, conn.sim.orgId);
    assert.equal(conn.done.integration.instanceUrl, conn.sim.instanceUrl);
    const lead = h.lead(ws.eventId, {
      contact: { firstName: "Sven", lastName: "Salesforce", email: "sven@sfco.test", company: "Sfco AG" },
    });
    await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    await syncedOf(ws.deviceKey, lead.id);
    const [ld] = conn.sim.list("Lead");
    assert.equal(ld!.Company, "Sfco AG");
    assert.equal(ld!.LeadSource, "Trade Show");
    assert.equal(
      ld!.Leadfair_Id__c,
      (await h.db.read(ws.tenantId, (q) => q.query("select contact_id from lead_entity where lead_id = $1", [lead.id])))
        .rows[0].contact_id,
    );
    assert.equal(conn.sim.list("Task")[0]!.WhoId, ld!.Id);
    assert.equal(conn.sim.log.filter((x) => x.path.endsWith("/composite")).length, 1);
    const t = await h.call("POST", `/api/integrations/${conn.integrationId}/test`, { token: ws.ownerToken });
    assert.equal(t.json.ok, true, t.text);
  });
  // @relation(TST-002, TST-003, REQ-F-002, scope=range_end)

  // @relation(REQ-F-060, scope=range_start)
  test("Contact + Account mode, org without the external-id field: matching keeps it duplicate-free", async () => {
    const ws = await h.workspace("Acctco");
    const conn = await h.connectSalesforce(ws, { mode: "contact_account", externalIdField: null });
    assert.equal(conn.done.mapping.active, true, JSON.stringify(conn.done.mapping.issues));
    for (const first of ["Anna", "Bert"]) {
      const lead = h.lead(ws.eventId, {
        contact: {
          firstName: first,
          lastName: "Konto",
          email: `${first.toLowerCase()}@acctco.test`,
          company: "Acctco GmbH",
        },
      });
      await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
      await syncedOf(ws.deviceKey, lead.id);
    }
    assert.equal(conn.sim.list("Account").length, 1, "one Account for the company");
    assert.equal(conn.sim.list("Contact").length, 2);
    assert.ok(conn.sim.list("Contact").every((c) => c.AccountId === conn.sim.list("Account")[0]!.Id));
    assert.deepEqual(
      conn.sim.list("Task").map((t) => t.WhatId),
      [conn.sim.list("Account")[0]!.Id, conn.sim.list("Account")[0]!.Id],
    );
  });
  // @relation(REQ-F-060, scope=range_end)

  // @relation(TST-004, TST-005, REQ-F-003, REQ-F-004, scope=range_start)
  test("mapping API: templates, compatible targets, dry-run blocks activation, preview shows the payload", async () => {
    const ws = await h.workspace("Mapco");
    const conn = await h.connectSalesforce(ws);
    const id = conn.integrationId;
    const tpl = await h.call("GET", `/api/integrations/${id}/templates`, { token: ws.ownerToken });
    assert.deepEqual(tpl.json.map((t: any) => t.mode).sort(), ["contact_account", "lead"]);
    const targets = await h.call(
      "GET",
      `/api/integrations/${id}/targets?object=Lead&source=answers.sw_users&event=${ws.eventId}`,
      { token: ws.ownerToken },
    );
    assert.equal(targets.json.sourceType, "number");
    assert.ok(targets.json.targets.includes("NumberOfEmployees"));
    assert.ok(!targets.json.targets.includes("Rating"));
    const base = tpl.json.find((t: any) => t.mode === "lead").doc;
    const person = base.objects[0];
    const broken = {
      ...base,
      objects: [
        {
          ...person,
          fields: [
            ...person.fields.filter((f: any) => f.target !== "Company" && f.target !== "Rating"),
            { target: "NumberOfEmployees", source: "answers.budget" },
            {
              target: "Rating",
              source: "answers.timeline",
              transforms: [
                {
                  op: "map",
                  values: { "< 3 months": "Hot", "3-12 months": "Lukewarm", "> 12 months": "Cold", unknown: "Cold" },
                },
              ],
            },
          ],
        },
      ],
    };
    const draft = await h.call("POST", `/api/integrations/${id}/mappings`, {
      token: ws.ownerToken,
      body: { doc: broken },
    });
    assert.equal(draft.status, 201, draft.text);
    assert.equal(draft.json.dryRun.ok, false);
    const act = await h.call("POST", `/api/integrations/${id}/mappings/${draft.json.version}/activate`, {
      token: ws.ownerToken,
    });
    assert.equal(act.status, 422);
    const byCode = (code: string) => act.json.issues.filter((i: any) => i.code === code).map((i: any) => i.field);
    assert.deepEqual(byCode("type_mismatch"), ["NumberOfEmployees"]);
    assert.deepEqual(byCode("picklist_value"), ["Rating"]);
    assert.deepEqual(byCode("required_unmapped"), ["Company"]);
    const fixed = {
      ...broken,
      objects: [
        {
          ...broken.objects[0],
          fields: [
            ...person.fields.filter((f: any) => f.target !== "Rating"),
            { target: "NumberOfEmployees", source: "answers.sw_users" },
            {
              target: "Rating",
              source: "answers.timeline",
              transforms: [{ op: "map", values: { "< 3 months": "Hot", "3-12 months": "Warm" }, fallback: "Cold" }],
            },
          ],
        },
      ],
    };
    const v = (await h.call("POST", `/api/integrations/${id}/mappings`, { token: ws.ownerToken, body: { doc: fixed } }))
      .json.version;
    const lead = h.lead(ws.eventId, {
      completedAt: undefined,
      answers: { interest: ["Software"], followup: "Offer", timeline: "< 3 months", sw_users: 40 },
    });
    await h.call("PUT", `/api/leads/${lead.id}`, { token: ws.deviceKey, body: lead });
    const pre = await h.call("POST", `/api/integrations/${id}/mappings/${v}/preview`, {
      token: ws.ownerToken,
      body: { leadId: lead.id },
    });
    assert.equal(pre.json.ok, true, JSON.stringify(pre.json.issues));
    assert.deepEqual([pre.json.payloads[0].fields.Rating, pre.json.payloads[0].fields.NumberOfEmployees], ["Hot", 40]);
    assert.equal(
      (await h.call("POST", `/api/integrations/${id}/mappings/${v}/activate`, { token: ws.ownerToken })).status,
      200,
    );
    const versions = (await h.call("GET", `/api/integrations/${id}/mappings`, { token: ws.ownerToken })).json;
    assert.deepEqual(
      versions.map((x: any) => [x.version, x.status]),
      [
        [v, "active"],
        [draft.json.version, "draft"],
        [1, "retired"],
      ],
    );
    await h.call("PUT", `/api/leads/${lead.id}`, {
      token: ws.deviceKey,
      body: { ...lead, completedAt: new Date().toISOString() },
    });
    await syncedOf(ws.deviceKey, lead.id);
    assert.equal(conn.sim.list("Lead")[0]!.Rating, "Hot", "the active mapping version is used");
    const audit = (await h.call("GET", "/api/audit?entity=lead&limit=50", { token: ws.ownerToken })).json as any[];
    assert.equal(audit.find((a) => a.action === "lead.synced").diff.mappingVersion, v);
  });
  // @relation(TST-004, TST-005, REQ-F-003, REQ-F-004, scope=range_end)

  // @relation(REQ-F-002, scope=range_start)
  test("OAuth: a reused or foreign state is refused; another user cannot complete my flow", async () => {
    const ws = await h.workspace("Stateco");
    const start = await h.call("POST", "/api/integrations", {
      token: ws.ownerToken,
      body: { kind: "salesforce", auth: "oauth" },
    });
    const adminEmail = `admin-${Date.now()}@stateco.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: adminEmail, role: "admin" } });
    const admin = await h.login(adminEmail);
    assert.equal(
      (
        await h.call("POST", "/api/integrations/oauth/complete", {
          token: admin,
          body: { state: start.json.state, code: "c" },
        })
      ).status,
      403,
    );
    // the other admin's attempt did not burn the state: the owner's first use reaches the CRM (bad code -> 400) ...
    assert.equal(
      (
        await h.call("POST", "/api/integrations/oauth/complete", {
          token: ws.ownerToken,
          body: { state: start.json.state, code: "c" },
        })
      ).status,
      400,
    );
    // ... and a second use is refused: single use
    assert.equal(
      (
        await h.call("POST", "/api/integrations/oauth/complete", {
          token: ws.ownerToken,
          body: { state: start.json.state, code: "c" },
        })
      ).status,
      409,
      "state is single use",
    );
    assert.equal(
      (await h.call("POST", "/api/integrations", { token: ws.deviceKey, body: { kind: "salesforce", auth: "oauth" } }))
        .status,
      403,
      "device keys cannot connect CRMs",
    );
  });
  // @relation(REQ-F-002, scope=range_end)
});

// @relation(REQ-F-060, scope=range_start)
test("leads captured before the CRM is connected wait, then go out in one batch on connect", async () => {
  const h2 = await harness({ crmFallback: "none" });
  try {
    const ws = await h2.workspace("Later");
    const leads = ["Anna Albers", "Bernd Brandt", "Carla Claasen", "Dieter Dorn"].map((n, i) =>
      h2.lead(ws.eventId, {
        contact: {
          firstName: n.split(" ")[0],
          lastName: n.split(" ")[1],
          email: `l${i}@later.test`,
          company: "Later GmbH",
        },
      }),
    );
    for (const l of leads) await h2.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    await h2.until(async () => {
      const r = (
        await h2.db.read(ws.tenantId, (q) =>
          q.query("select count(*)::int as n from lead_sync where reason = 'waiting for a CRM connection'"),
        )
      ).rows[0].n;
      return r === leads.length;
    });
    const csv = await h2.call("GET", "/api/leads.csv", { token: ws.deviceKey });
    assert.equal(csv.text.trim().split("\n").length, 5, "CSV fallback has every lead");
    const conn = await h2.connectHubSpot(ws, { externalIdProperty: true });
    await h2.until(
      async () =>
        ((await h2.call("GET", "/api/leads", { token: ws.deviceKey })).json as any[]).every(
          (l) => l.sync.status === "synced",
        ),
      20_000,
    );
    assert.equal(conn.sim.list("contacts").length, 4);
    assert.equal(conn.sim.list("companies").length, 1, "one company, created once and linked by the others");
    assert.equal(
      conn.sim.log.filter((x) => x.path === "/crm/v3/objects/contacts/batch/read").length,
      1,
      "one batched e-mail lookup",
    );
    const ran = await h2.until(async () =>
      ((await h2.call("GET", "/api/audit?entity=integration", { token: ws.ownerToken })).json as any[]).find(
        (a) => a.action === "crm.backfill_ran",
      ),
    );
    assert.equal(ran.diff.synced, 4);
  } finally {
    await h2.stop();
  }
});
// @relation(REQ-F-060, scope=range_end)
