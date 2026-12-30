// @relation(TST-036, REQ-F-070, TST-039, REQ-F-072, REQ-F-006, REQ-F-005, scope=file)
// Dashboard read models + setup (SPEC-04): leads grid with server-side filter/sort/pagination and
// role scoping (API part), lead detail, live counters, the
// 6-step setup checklist in its fixed order with the skippable CRM step and the test lead,
// questionnaire versions, event clone, member removal.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());
const Q = {
  id: "q",
  title: "Qualification",
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["Drives", "Sensors"], required: true },
    { id: "notes", label: "Notes", type: "text" },
  ],
  scoreRules: [{ question: "interest", includes: "Drives", points: 60 }],
};

// @relation(TST-036, REQ-F-070, scope=range_start)
describe("leads grid (API): filter, sort, paginate, scoped", () => {
  test("server-side filter + sort + pagination; booth staff see only their own; out-of-scope events are empty", async () => {
    const ws = await h.workspace("Grid");
    const tag = randomUUID().slice(0, 4);
    for (let i = 0; i < 25; i++) {
      const l = h.lead(ws.eventId, {
        contact: {
          firstName: "P",
          lastName: `Name${String(i).padStart(2, "0")}${tag}`,
          company: i % 5 === 0 ? `Acme${tag}` : `Other${tag}`,
          email: `p${i}-${tag}@grid.test`,
        },
        source: i % 2 ? "card" : "manual",
      });
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    }
    const page = (
      await h.call("GET", `/api/dashboard/leads?event=${ws.eventId}&sort=name&dir=asc&limit=10&offset=10`, {
        token: ws.ownerToken,
      })
    ).json;
    assert.equal(page.total, 25);
    assert.deepEqual(
      page.items.map((x: any) => x.name),
      Array.from({ length: 10 }, (_, i) => `P Name${String(i + 10).padStart(2, "0")}${tag}`),
    );
    const acme = (await h.call("GET", `/api/dashboard/leads?q=acme${tag}`, { token: ws.ownerToken })).json;
    assert.equal(acme.total, 5);
    assert.equal((await h.call("GET", `/api/dashboard/leads?source=card`, { token: ws.ownerToken })).json.total, 12);
    assert.equal(
      (await h.call("GET", `/api/dashboard/leads?q=${encodeURIComponent("%")}`, { token: ws.ownerToken })).json.total,
      0,
      "LIKE wildcards are escaped",
    );
    assert.equal((await h.call("GET", `/api/dashboard/leads?limit=1000`, { token: ws.ownerToken })).status, 400);
    const item = page.items[0];
    assert.ok(
      ["pending", "synced", "review", "error"].includes(item.sync.status) &&
        typeof item.score === "number" &&
        item.consent === false &&
        item.marketing.state === "pending",
      "booth tick, DOI not confirmed",
    );
    // booth staff: own leads only
    const staff = `s-${randomUUID().slice(0, 6)}@grid.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
    });
    const S = await h.login(staff, false);
    const own = h.lead(ws.eventId, { contact: { lastName: `Mine${tag}`, email: `mine-${tag}@grid.test` } });
    await h.call("PUT", `/api/leads/${own.id}`, { token: S, body: own });
    assert.deepEqual(
      (await h.call("GET", "/api/dashboard/leads", { token: S })).json.items.map((x: any) => x.id),
      [own.id],
    );
    assert.equal((await h.call("GET", `/api/leads/${item.id}`, { token: S })).status, 404, "someone else's lead");
    // event-scoped manager of another event sees nothing of this one
    const ev2 = (
      await h.call("POST", "/api/events", {
        token: ws.ownerToken,
        body: { slug: `other-${tag}`, name: "Other", questionnaire: Q },
      })
    ).json;
    const mgr = `m-${randomUUID().slice(0, 6)}@grid.test`;
    await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: { email: mgr, role: "event_manager", eventScopes: [ev2.id] },
    });
    const M = await h.login(mgr, false);
    assert.equal((await h.call("GET", `/api/dashboard/leads?event=${ws.eventId}`, { token: M })).json.total, 0);
    assert.equal((await h.call("GET", `/api/leads/${item.id}`, { token: M })).status, 404);
    assert.equal((await h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token: M })).status, 404);
  });

  test("lead detail: contact, answers with labels, consent records, AI provenance, sync; CRM error text only for sync.read", async () => {
    const ws = await h.workspace("Detail");
    const l = h.lead(ws.eventId, {
      consent: {
        marketingEmail: true,
        capturedAt: new Date().toISOString(),
        noticeVersion: "default-v1",
        language: "de",
      },
    });
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    await h.until(
      async () => (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json.sync.status === "synced",
    );
    const d = (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json;
    assert.equal(d.lead.contact.lastName, "Muster");
    assert.ok(d.questions.some((q: any) => q.id === "interest" && q.label));
    assert.deepEqual(d.consents.map((c: any) => `${c.purpose}:${c.legal_basis}`).sort(), [
      "lead_capture:legitimate_interest",
      "marketing_email:consent",
    ]);
    assert.equal(d.consents.find((c: any) => c.purpose === "marketing_email").language, "de");
    assert.ok(Array.isArray(d.extraction) && Array.isArray(d.log) && d.log.length > 0);
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q(
        "update lead_sync set status = 'error', reason = 'HubSpot rejected industry: secret detail' where lead_id = $1",
        [l.id],
      ),
    );
    const viewer = `v-${randomUUID().slice(0, 6)}@d.test`;
    await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email: viewer, role: "viewer" } });
    const V = await h.login(viewer, false);
    const vd = (await h.call("GET", `/api/leads/${l.id}`, { token: V })).json;
    assert.ok(!JSON.stringify(vd).includes("secret detail"), "viewers get the generic reason");
    assert.deepEqual(vd.log, []);
    assert.match(
      (await h.call("GET", `/api/leads/${l.id}`, { token: ws.ownerToken })).json.sync.reason,
      /secret detail/,
    );
  });
});
// @relation(TST-036, REQ-F-070, scope=range_end)

// @relation(TST-039, REQ-F-072, scope=range_start)
describe("live counters", () => {
  // @relation(US-351-AC1, US-356, scope=range_start)
  test("a newly synced report is counted at once, per event, user, source, and synced vs error", async () => {
    const ws = await h.workspace("Live");
    const before = (await h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.equal(before.total, 0);
    const l = h.lead(ws.eventId, { source: "card" });
    await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l });
    const t0 = Date.now();
    const a = await h.until(async () => {
      const r = (await h.call("GET", `/api/dashboard/analytics?event=${ws.eventId}`, { token: ws.ownerToken })).json;
      return r.sync.synced === 1 ? r : null;
    });
    assert.ok(Date.now() - t0 < 60_000, "<= 60 s");
    assert.deepEqual([a.total, a.lastHour, a.today], [1, 1, 1]);
    assert.deepEqual(a.bySource, [{ key: "card", count: 1 }]);
    // Team level by default, no per-person counts (tests/privacy/statistics-consent-deletion.int.test.ts)
    assert.equal(a.byUser, null);
    assert.equal(a.byEvent[0].eventId, ws.eventId);
    assert.equal(a.byHour.length, 1);
    assert.equal(
      (await h.call("GET", `/api/dashboard/analytics`, { token: ws.deviceKey })).status,
      403,
      "device keys have no analytics",
    );
  });
  // @relation(US-351-AC1, US-356, scope=range_end)
});
// @relation(TST-039, REQ-F-072, scope=range_end)

// @relation(REQ-F-006, scope=range_start)
describe("setup checklist: 6 steps in fixed order, CRM skippable, test lead", () => {
  const steps = async (ws: { ownerToken: string }, eventId: string) =>
    (await h.call("GET", `/api/events/${eventId}/setup`, { token: ws.ownerToken })).json;

  test("from zero with the CRM skipped (CSV fallback): every step turns done, completion is recorded", async () => {
    const owner = `o-${randomUUID().slice(0, 6)}@setup.test`;
    const T = await h.login(owner);
    const tenant = (await h.call("POST", "/api/tenants", { token: T, body: { name: "Setup GmbH" } })).json.tenant.id;
    const ev = await h.call("POST", "/api/events", {
      token: T,
      body: { slug: "hm27", name: "Hannover Messe 2027", questionnaire: { id: "q", title: "Q", questions: [] } },
    });
    assert.equal(ev.status, 201);
    const s0 = await steps({ ownerToken: T }, ev.json.id);
    assert.deepEqual(
      s0.steps.map((x: any) => x.key),
      ["event", "questionnaire", "crm", "mapping", "staff", "test_lead"],
      "fixed order, exactly 6",
    );
    assert.deepEqual(
      s0.steps.map((x: any) => x.done),
      [false, false, false, false, false, false],
    );
    assert.ok(s0.startedAt);
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ev.json.id}`, {
          token: T,
          body: { startsOn: "2027-04-16", endsOn: "2027-04-12" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await h.call("PATCH", `/api/events/${ev.json.id}`, {
          token: T,
          body: {
            startsOn: "2027-04-12",
            endsOn: "2027-04-16",
            venue: "Messegelände Hannover",
            booth: "Halle 9 / B21",
            languages: ["de", "en"],
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (await h.call("PUT", `/api/events/${ev.json.id}/questionnaire`, { token: T, body: { questionnaire: Q } })).json
        .version,
      2,
    );
    assert.equal(
      (await h.call("POST", `/api/events/${ev.json.id}/setup/skip-crm`, { token: T, body: { skipped: true } })).status,
      200,
    );
    assert.equal(
      (
        await h.call("POST", "/api/members", {
          token: T,
          body: {
            email: `staff-${randomUUID().slice(0, 6)}@setup.test`,
            role: "booth_staff",
            eventScopes: [ev.json.id],
          },
        })
      ).status,
      201,
    );
    const mid = await steps({ ownerToken: T }, ev.json.id);
    assert.deepEqual(
      mid.steps.map((x: any) => x.done),
      [true, true, true, true, true, false],
    );
    assert.equal(mid.steps[2].skipped, true);
    const tl = await h.call("POST", `/api/events/${ev.json.id}/setup/test-lead`, { token: T });
    assert.equal(tl.status, 201);
    const done = await h.until(async () => {
      const s = await steps({ ownerToken: T }, ev.json.id);
      return s.done === 6 ? s : null;
    });
    assert.ok(done.completedAt);
    const audit = (
      await h.db.read(tenant, (q) => q.query("select diff from audit_log where action = 'setup.completed'"))
    ).rows;
    assert.equal(audit.length, 1);
    assert.equal(typeof audit[0].diff.minutes, "number");
  });

  test("with HubSpot connected the CRM and mapping steps are done by the connection, the test lead lands in HubSpot", async () => {
    const ws = await h.workspace("SetupCrm");
    const conn = await h.connectHubSpot(ws, { externalIdProperty: true });
    const s = await steps(ws, ws.eventId);
    assert.deepEqual(
      [s.steps[2].done, s.steps[2].skipped, s.steps[2].summary.kind, s.steps[3].done],
      [true, false, "hubspot", true],
    );
    const tl = (await h.call("POST", `/api/events/${ws.eventId}/setup/test-lead`, { token: ws.ownerToken })).json;
    await h.until(async () => (await steps(ws, ws.eventId)).steps[5].done);
    const crmId = (await h.call("GET", `/api/leads/${tl.leadId}`, { token: ws.ownerToken })).json.sync.crmId;
    assert.ok(conn.sim.objects.contacts!.has(crmId), "one record written to HubSpot");
  });

  // @relation(REQ-F-005, scope=range_start)
  test("questionnaire validation, clone with options, member removal rules", async () => {
    const ws = await h.workspace("Clone");
    const dup = { ...Q, questions: [Q.questions[0], Q.questions[0]] };
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
          token: ws.ownerToken,
          body: { questionnaire: dup },
        })
      ).status,
      422,
    );
    const cyc = {
      ...Q,
      questions: [
        { id: "a", label: "A", type: "text", showIf: [{ question: "b" }] },
        { id: "b", label: "B", type: "text", showIf: [{ question: "a" }] },
      ],
    };
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
          token: ws.ownerToken,
          body: { questionnaire: cyc },
        })
      ).status,
      422,
    );
    assert.equal(
      (
        await h.call("PUT", `/api/events/${ws.eventId}/questionnaire`, {
          token: ws.ownerToken,
          body: { questionnaire: { ...Q, questions: [{ id: "x", label: "X", type: "single" }] } },
        })
      ).status,
      422,
      "single needs options",
    );
    await h.call("PUT", `/api/events/${ws.eventId}/badge-provider`, {
      token: ws.ownerToken,
      body: { provider: { provider: "fake" } },
    });
    await h.call("PUT", `/api/events/${ws.eventId}/follow-up-template`, {
      token: ws.ownerToken,
      body: {
        version: 0,
        template: {
          defaultLanguage: "en",
          fromName: "X",
          variants: [{ key: "a", language: "en", subject: "s", body: "b" }],
        },
      },
    });
    const staff = `s-${randomUUID().slice(0, 6)}@clone.test`;
    const staffId = (
      await h.call("POST", "/api/members", {
        token: ws.ownerToken,
        body: { email: staff, role: "booth_staff", eventScopes: [ws.eventId] },
      })
    ).json.userId;
    const c = await h.call("POST", `/api/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body: { slug: "demo-2028", name: "Messe 2028", startsOn: "2028-04-10", endsOn: "2028-04-14" },
    });
    assert.equal(c.status, 201, c.text);
    assert.deepEqual([c.json.name, c.json.startsOn, c.json.staffCopied], ["Messe 2028", "2028-04-10", 1]);
    assert.notEqual(c.json.id, ws.eventId);
    const src = (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.deepEqual(c.json.questionnaire, src.questionnaire, "equal questionnaire");
    assert.equal(
      (await h.call("GET", `/api/events/${c.json.id}/badge-provider`, { token: ws.ownerToken })).status,
      200,
    );
    assert.ok(
      (await h.call("GET", `/api/events/${c.json.id}/follow-up-template`, { token: ws.ownerToken })).json.template,
    );
    const members = (await h.call("GET", "/api/members", { token: ws.ownerToken })).json as any[];
    assert.deepEqual(
      members.find((m) => m.userId === staffId).eventScopes.sort(),
      [ws.eventId, c.json.id].sort(),
      "staff copied",
    );
    assert.equal(
      (
        await h.call("POST", `/api/events/${ws.eventId}/clone`, {
          token: ws.ownerToken,
          body: { slug: "demo-2028", name: "again" },
        })
      ).status,
      409,
    );
    // members
    const me = (await h.call("GET", "/api/me", { token: ws.ownerToken })).json.principal;
    void me;
    const ownerId = members.find((m) => m.role === "owner").userId;
    assert.equal(
      (await h.call("DELETE", `/api/members/${ownerId}`, { token: ws.ownerToken })).status,
      409,
      "not yourself / not the last owner",
    );
    assert.equal((await h.call("DELETE", `/api/members/${staffId}`, { token: ws.ownerToken })).status, 200);
    assert.equal(
      (await h.call("GET", "/api/tenant", { token: await h.login(staff, false) })).status,
      403,
      "the removed member has no access",
    );
    assert.equal((await h.call("DELETE", `/api/members/${staffId}`, { token: ws.ownerToken })).status, 404);
  });
  // @relation(REQ-F-005, scope=range_end)
});
// @relation(REQ-F-006, scope=range_end)

describe("SPEC-04 workspace picker: /api/me names only the caller's own workspaces", () => {
  test("a user in two workspaces sees both names; a member of one never sees the other's name", async () => {
    const a = await h.workspace("PickerA");
    const b = await h.workspace("PickerB");
    // the owner of A is invited into B, too
    assert.equal(
      (await h.call("POST", "/api/members", { token: b.ownerToken, body: { email: a.ownerEmail, role: "viewer" } }))
        .status < 300,
      true,
    );
    const meA = (await h.call("GET", "/api/me", { token: a.ownerToken })).json;
    const byId = Object.fromEntries(meA.memberships.map((m: any) => [m.tenantId, m]));
    assert.equal(byId[a.tenantId].tenantName, "PickerA");
    assert.equal(byId[b.tenantId].tenantName, "PickerB");
    assert.equal(byId[b.tenantId].role, "viewer");
    const meB = (await h.call("GET", "/api/me", { token: b.ownerToken })).json;
    assert.deepEqual(
      meB.memberships.map((m: any) => [m.tenantId, m.tenantName]),
      [[b.tenantId, "PickerB"]],
    );
    // a device key (principal, no identity) gets no membership list
    const dk = (await h.call("GET", "/api/me", { token: a.deviceKey })).json;
    assert.deepEqual(dk.memberships, []);
  });
});
