// @relation(US-421-AC3, REQ-F-080, scope=file)
// The /v1 operations that stand for console routes
// (apps/api/src/v1/console.ts) have the console's permission, role by role:
//   - every role (and an API key with every scope) the /v1 gate refuses, the console route refuses too
//     (403; a 404 counts only where the owner's same request is not a 404, i.e. the resource exists);
//   - every role the gate lets through, the console route does not refuse (no 403), except the listed
//     ownership rules (booth staff act on their own leads only);
// and they behave like the console route: same answer, problems instead of {error}, Idempotency-Key replays,
// event scope, OAuth access tokens.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { can, type Subject } from "@leadfair/policy";
import { harness, type Harness } from "../helpers/harness.ts";
import { consoleBridges, consolePath } from "../../apps/api/src/v1/console.ts";
import { encodePng } from "../../apps/api/src/branding/png.ts";

/** a navy 300x100 logo (PNG) */
const LOGO = {
  light: {
    contentType: "image/png",
    dataBase64: encodePng({
      width: 300,
      height: 100,
      rgba: new Uint8Array(300 * 100 * 4).map((_, i) => [26, 37, 71, 255][i % 4]!),
    }).toString("base64"),
  },
};

/** a 96 px PNG profile photo */
const PHOTO = {
  contentType: "image/png",
  dataBase64: encodePng({
    width: 96,
    height: 96,
    rgba: new Uint8Array(96 * 96 * 4).map((_, i) => [120, 90, 60, 255][i % 4]!),
  }).toString("base64"),
};

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let ws: Ws;
let other: string; // a second event of the workspace, outside the event manager's scope
const roles: Record<string, { token: string; subject: Subject; userId?: string }> = {};
let leadId = "";
let draftIdOf = ""; // a follow-up draft of the fixture lead
let importId = "";
let integrationId = "";
let targetId = ""; // a booth member of the event (approve, resend)
let seatUser = "";
let goneId = ""; // a member to remove

const ROLE_SCOPES: Record<string, "event" | null> = {
  admin: null,
  event_manager: "event",
  reviewer: "event",
  viewer: "event",
  booth_staff: "event",
  expert: "event",
};

before(async () => {
  h = await harness();
  ws = await h.workspace("Bridge");
  roles.owner = { token: ws.ownerToken, subject: { kind: "user", role: "owner", eventScopes: null, mfa: true } };
  for (const [role, sc] of Object.entries(ROLE_SCOPES)) {
    const email = `${role.replace("_", "")}-${randomUUID().slice(0, 6)}@bridge.test`;
    const eventScopes = sc ? [ws.eventId] : null;
    const r = await h.call("POST", "/api/members", { token: ws.ownerToken, body: { email, role, eventScopes } });
    assert.equal(r.status, 201, r.text);
    const mfa = role === "admin";
    roles[role] = {
      token: await h.login(email, mfa),
      subject: { kind: "user", role: role as Subject["role"], eventScopes, mfa },
      userId: r.json.userId,
    };
  }
  const key = await h.call("POST", "/api/api-keys", {
    token: ws.ownerToken,
    body: {
      name: "all scopes",
      scopes: [
        "tenant.read",
        "event.read",
        "lead.capture",
        "lead.read",
        "lead.export",
        "extract.run",
        "webhook.read",
        "webhook.manage",
      ],
    },
  });
  roles.apikey = {
    token: key.json.key,
    subject: {
      kind: "apikey",
      role: "integration",
      eventScopes: null,
      mfa: false,
      scopes: [
        "tenant.read",
        "event.read",
        "lead.capture",
        "lead.read",
        "lead.export",
        "extract.run",
        "webhook.read",
        "webhook.manage",
      ],
    },
  };
  const l = h.lead(ws.eventId);
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  leadId = l.id;
  draftIdOf = (await h.call("POST", `/api/leads/${leadId}/drafts`, { token: ws.ownerToken, body: {} })).json.id;
  const imp = await h.call("POST", `/api/events/${ws.eventId}/imports`, {
    token: ws.ownerToken,
    body: { fileName: "list.csv", bytes: 20, parts: 1 },
  });
  assert.equal(imp.status, 201, imp.text);
  importId = imp.json.id;
  integrationId = (await h.connectHubSpot(ws)).integrationId;
  const ev2 = await h.call("POST", "/api/events", {
    token: ws.ownerToken,
    body: {
      slug: "second",
      name: "Second",
      questionnaire: (await h.call("GET", `/api/events/${ws.eventId}`, { token: ws.ownerToken })).json.questionnaire,
    },
  });
  other = ev2.json.id;
  for (const [label, set] of [
    ["target", (id: string) => (targetId = id)],
    ["seat", (id: string) => (seatUser = id)],
    ["gone", (id: string) => (goneId = id)],
  ] as const) {
    const r = await h.call("POST", "/api/members", {
      token: ws.ownerToken,
      body: {
        email: `${label}-${randomUUID().slice(0, 6)}@bridge.test`,
        role: "booth_staff",
        eventScopes: [ws.eventId],
      },
    });
    set(r.json.userId);
  }
});
after(() => h?.stop());

/** a realistic request per operation (real ids of the workspace) */
function request(op: string): {
  params: Record<string, string | number>;
  query?: Record<string, string>;
  body?: unknown;
} {
  const e = { eventId: ws.eventId };
  const lead = { leadId };
  const map = { integrationId, version: 1 };
  const R: Record<string, { params: Record<string, string | number>; query?: Record<string, string>; body?: unknown }> =
    {
      updateEvent: { params: e, body: { venue: "Halle 9" } },
      cloneEvent: { params: e, body: { slug: `c-${randomUUID().slice(0, 8)}`, name: "Clone" } },
      replaceEventQuestionnaire: {
        params: e,
        body: {
          questionnaire: { id: "q2", title: "Q", questions: [{ id: "interest", type: "text", label: "Interest" }] },
        },
      },
      putBadgeSetup: { params: e, body: { kind: "vcard" } },
      putPretixSetup: { params: e, body: { baseUrl: "https://pretix.example.org", organizer: "org", event: "ev" } },
      testBadgeScan: { params: e, body: { payload: "BEGIN:VCARD\nFN:Max Muster\nEND:VCARD" } },
      putFollowUpTemplate: {
        params: e,
        body: {
          version: 0,
          template: {
            defaultLanguage: "en",
            fromName: "Bridge Sales",
            variants: [{ key: "a", language: "en", subject: "Hi", body: "Thanks" }],
            attachments: [],
          },
        },
      },
      skipSetupCrm: { params: e, body: { skipped: true } },
      sendSetupTestLead: { params: e },
      createImport: { params: e, body: { fileName: "b.csv", bytes: 20, parts: 1 } },
      uploadImportPart: {
        params: { importId, part: 0 },
        body: { data: Buffer.from("email\nx@y.de\n").toString("base64") },
      },
      dryRunImport: { params: { importId }, body: { organiser: "Org", mapping: {} } },
      runImport: { params: { importId }, body: { organiser: "Org", mapping: {} } },
      undoImport: { params: { importId } },
      sendFollowUp: { params: lead, body: { idempotencyKey: `k-${randomUUID().slice(0, 12)}` } },
      previewFollowUp: { params: lead },
      createFollowUpDraft: { params: lead, body: { language: "en" } },
      markFollowUpDraftSent: { params: { leadId, draftId: draftIdOf }, body: {} },
      assignLeadOwner: { params: lead, body: { ownerUserId: targetId } },
      retryLeadSync: { params: lead },
      decideHeldLead: { params: lead, body: { action: "approve" } },
      deleteLeads: { params: {}, body: { ids: [leadId] } },
      decideSamePerson: { params: {}, body: { key: `${leadId}|contact:x`, decision: "different" } },
      decideReviewItem: { params: { itemId: randomUUID() }, body: { decision: "reject" } },
      fixSyncError: { params: lead, body: { field: "industry", value: "Machinery" } },
      retrySyncError: { params: lead, body: {} },
      retryAllSyncErrors: { params: {} },
      putRoutingRules: { params: {}, body: { eventId: ws.eventId, rules: [] } },
      createIntegration: { params: {}, body: { kind: "hubspot", auth: "oauth" } },
      completeIntegrationOAuth: { params: {}, body: { state: "s".repeat(24), code: "c" } },
      createMappingDraft: { params: { integrationId }, body: { template: "contact_company" } },
      activateMapping: { params: map },
      checkMapping: { params: map },
      fixMappingPicklist: { params: map, body: { object: "contact", field: "industry" } },
      removeMember: { params: { userId: goneId } },
      approveMember: { params: { userId: targetId } },
      putContactButtons: { params: {}, body: { buttons: ["phone", "teams"] } },
      putKeyAccountRule: { params: {}, query: { event: ws.eventId }, body: { mode: "owned", alertsEnabled: true } },
      handOverMemberConversations: { params: { userId: seatUser }, body: { toUserId: targetId, eventId: ws.eventId } },
      createInvites: {
        params: {},
        body: {
          invitees: [{ email: `inv-${randomUUID().slice(0, 6)}@bridge.test` }],
          role: "booth_staff",
          eventId: ws.eventId,
        },
      },
      resendInvite: { params: { userId: targetId }, body: { eventId: ws.eventId } },
      createJoinCode: { params: {}, body: { eventId: ws.eventId } },
      revokeJoinCode: { params: {}, body: { eventId: ws.eventId } },
      wipeDevice: { params: { deviceId: "no-such-device" } },
      createCheckout: { params: {}, body: { plan: "event_s", eventId: ws.eventId } },
      openBillingPortal: { params: {} },
      reconcileLicence: { params: { licenceId: randomUUID() } },
      assignSeat: { params: { licenceId: randomUUID(), userId: seatUser } },
      removeSeat: { params: { licenceId: randomUUID(), userId: seatUser } },
      publishConsentNotice: {
        params: {},
        body: {
          purpose: "marketing_email",
          language: "en",
          version: `b-${randomUUID().slice(0, 6)}`,
          body: "We send you the offer.",
        },
      },
      uploadEmailAsset: {
        params: {},
        body: {
          filename: "a.pdf",
          contentType: "application/pdf",
          dataBase64: Buffer.from("%PDF-1.4 bridge").toString("base64"),
        },
      },
      setSendingDomain: { params: {}, body: { domain: "bridge.example" } },
      verifySendingDomain: { params: {} },
      putMailPolicy: {
        params: {},
        body: {
          doiTiming: "on_sync",
          doiReminderDays: 3,
          doiExpiryDays: 7,
          noticeMail: true,
          privacyUrl: "https://bridge.example/privacy",
        },
      },
      createDsar: {
        params: {},
        body: {
          kind: "access",
          leadIds: [leadId],
          subject: { email: "max@muster.de" },
          verification: { method: "email_reply", reference: "ticket 1" },
        },
      },
      runRetention: { params: {} },
      searchSubjects: { params: {}, body: { email: "max@muster.de" } },
      putRetention: { params: {}, body: null },
      putAnalyticsSetting: { params: {}, body: { perPerson: false } },
      putWorkspaceLogo: { params: {}, body: LOGO },
      removeWorkspaceLogo: { params: {} },
      putBrandAccent: { params: {}, body: { accent: "#C9EB3F" } },
      putEventLogo: { params: { eventId: ws.eventId }, body: LOGO },
      removeEventLogo: { params: { eventId: ws.eventId } },
      putMyPhoto: { params: {}, body: PHOTO },
      removeMyPhoto: { params: {} },
      putMemberPhoto: { params: { userId: targetId }, body: { ...PHOTO, consent: true } },
      removeMemberPhoto: { params: { userId: targetId } },
      importMemberPhoto: { params: { userId: targetId }, body: { source: "fake-directory", consent: true } },
    };
  return R[op]!;
}

/** where the console narrows the gate on purpose: [operationId, role] -> reason */
const NARROWER: Record<string, string> = {
  "sendFollowUp booth_staff": "booth staff send for leads they captured (the fixture lead is the device key's)",
  "sendFollowUp apikey": "API keys have no followup.send",
  "previewFollowUp booth_staff": "own leads only",
  // @relation(US-346, scope=range_start)
  "createFollowUpDraft booth_staff":
    "the conversation's owner, its capturer or someone who may edit it (the fixture lead is the device key's), stated in the description",
  // @relation(US-346, scope=range_end)
  // @relation(US-346, scope=range_start)
  "markFollowUpDraftSent booth_staff": "as above",
  // @relation(US-346, scope=range_end)
  "putAnalyticsSetting admin": "owners only, stated in the operation's description",
  "putWorkspaceLogo event_manager":
    "the workspace logo needs a manager of all events (this one is event-scoped), stated in the description",
  "removeWorkspaceLogo event_manager": "workspace-wide branding, as above",
  "putBrandAccent event_manager": "workspace-wide branding, as above",
  "putMyPhoto apikey": "an API key has no profile photo (a signed-in person only), stated in the description",
  "removeMyPhoto apikey": "as above",
};

// destructive operations last (the member, the lead and the import are used by the others)
const LAST = ["removeMember", "deleteLeads", "undoImport"];
const bridges = () =>
  consoleBridges()
    .filter((b) => b.action)
    .sort(
      (a, b) =>
        Number(LAST.includes(a.operationId)) - Number(LAST.includes(b.operationId)) ||
        LAST.indexOf(a.operationId) - LAST.indexOf(b.operationId),
    );

const qs = (q: Record<string, string> | undefined) => (q ? `?${new URLSearchParams(q)}` : "");

async function callConsole(b: ReturnType<typeof consoleBridges>[number], token: string) {
  const r = request(b.operationId);
  let body = r.body;
  if (b.operationId === "putRetention")
    body = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json.rules;
  return h.call(b.console.split(" ")[0]!, consolePath(b, r.params) + qs(r.query), {
    token,
    ...(body !== undefined ? { body } : {}),
  });
}

// @relation(US-421-AC3, scope=range_start)
describe("/v1 console operations: the happy path", () => {
  test("the owner's realistic request through /v1: never refused, never a server error; most succeed", async () => {
    const st: Record<string, number> = {};
    for (const b of bridges()) {
      const r = request(b.operationId);
      let body = r.body;
      if (b.operationId === "putRetention")
        body = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json.rules;
      const path =
        b.path.replace(/\{(\w+)\}/g, (_m, k: string) => encodeURIComponent(String(r.params[k]))) + qs(r.query);
      const res = await h.call(b.method.toUpperCase(), path, {
        token: ws.ownerToken,
        ...(body !== undefined ? { body } : {}),
        headers: { "idempotency-key": randomUUID() },
      });
      st[b.operationId] = res.status;
      assert.ok(![401, 403, 500].includes(res.status), `${b.operationId}: ${res.status} ${res.text.slice(0, 200)}`);
      if (res.status >= 400) assert.equal(res.headers.get("content-type"), "application/problem+json", b.operationId);
    }
    const ok = Object.values(st).filter((x) => x < 300).length;
    console.log(`owner through /v1: ${ok}/${Object.keys(st).length} 2xx`, JSON.stringify(st));
    assert.ok(ok >= 30, `${ok} operations answered 2xx`);
  });
});
// @relation(US-421-AC3, scope=range_end)

// @relation(US-421-AC3, REQ-F-080, scope=range_start)
describe("/v1 console operations: the console's permission, role by role", () => {
  test("every bridged operation has a realistic request in this test", () => {
    for (const b of bridges()) assert.ok(request(b.operationId), b.operationId);
  });
  test("per role: the /v1 gate refuses exactly whom the console refuses", async () => {
    const problems: string[] = [];
    let refused = 0;
    let via404 = 0;
    for (const b of bridges()) {
      const gate = (s: Subject) =>
        (can(s, b.action!).allow || false) && (b.alsoRequires ?? []).every((a) => can(s, a).allow);
      const order = ["apikey", "expert", "booth_staff", "viewer", "reviewer", "event_manager", "admin", "owner"];
      let ownerStatus = 0;
      const seen: Record<string, number> = {};
      for (const role of order) {
        const r = await callConsole(b, roles[role]!.token);
        seen[role] = r.status;
        if (role === "owner") ownerStatus = r.status;
      }
      for (const role of order) {
        const st = seen[role]!;
        if (!gate(roles[role]!.subject)) {
          refused++;
          if (st === 404) via404++;
          if (!(st === 403 || (st === 404 && ownerStatus !== 404)))
            problems.push(`${b.operationId} ${role}: gate refuses, console answered ${st}`);
        } else if (st === 403 && !NARROWER[`${b.operationId} ${role}`])
          problems.push(`${b.operationId} ${role}: gate lets through, console refused (403)`);
      }
    }
    assert.deepEqual(problems, []);
    // not vacuous: most refusals are the console's own 403
    assert.ok(refused >= 200 && via404 <= refused / 4, `refused ${refused}, of them 404 ${via404}`);
    console.log(
      `role matrix: ${bridges().length} operations x 8 principals, ${refused} refused by the gate (${via404} of them a console 404)`,
    );
  });
});
// @relation(US-421-AC3, REQ-F-080, scope=range_end)

// @relation(US-421-AC3, scope=range_start)
describe("/v1 console operations behave like the console route", () => {
  test("the same change through /v1: answer, audit and problem details", async () => {
    const r = await h.call("PATCH", `/v1/events/${ws.eventId}`, { token: ws.ownerToken, body: { booth: "B-17" } });
    assert.equal(r.status, 200, r.text);
    assert.equal(
      (await h.db.read(ws.tenantId, (q) => q.query("select booth from event where id = $1", [ws.eventId]))).rows[0]
        .booth,
      "B-17",
    );
    // a console 400 (a rule beyond the schema) is a 422 problem; unknown ids a 404 problem
    const bad = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: ws.ownerToken,
      body: { startsOn: "2027-05-02", endsOn: "2027-05-01" },
    });
    assert.ok([400, 422].includes(bad.status), bad.text);
    assert.equal(bad.headers.get("content-type"), "application/problem+json");
    const nf = await h.call("PATCH", `/v1/events/${randomUUID()}`, { token: ws.ownerToken, body: { booth: "x" } });
    assert.equal(nf.status, 404);
    assert.equal(nf.json.code, "not_found");
    // schema errors are refused by /v1 before the console route runs
    assert.equal(
      (await h.call("PATCH", `/v1/events/${ws.eventId}`, { token: ws.ownerToken, body: { nope: 1 } })).status,
      400,
    );
  });

  // @relation(US-229-AC2, scope=range_start)
  test("the key-account rule through /v1: the event as a query parameter, the event manager's scope, no API key", async () => {
    const put = (token: string, event: string | null, body: unknown) =>
      h.call("PUT", `/v1/key-accounts/rule${event ? `?event=${event}` : ""}`, { token, body });
    const r = await put(roles.event_manager!.token, ws.eventId, {
      mode: "list",
      list: ["Müller GmbH;mueller.example"],
      alertsEnabled: false,
    });
    assert.equal(r.status, 200, r.text);
    const g = (await h.call("GET", `/api/key-accounts/rule?event=${ws.eventId}`, { token: ws.ownerToken })).json;
    assert.deepEqual([g.mode, g.alertsEnabled, g.list], ["list", false, ["Müller GmbH;mueller.example"]]);
    assert.equal(
      (await put(roles.event_manager!.token, other, { mode: "owned" })).status,
      403,
      "an event they do not manage (as in the console)",
    );
    assert.equal((await put(ws.ownerToken, null, { mode: "owned" })).status, 400, "the event is required");
    assert.ok(
      [400, 422].includes((await put(ws.ownerToken, ws.eventId, { mode: "field" })).status),
      "the console's schema refines here too (a field rule needs field and value)",
    );
    assert.equal((await put(roles.apikey!.token, ws.eventId, { mode: "owned" })).status, 403, "not an API-key scope");
    assert.equal((await put(ws.ownerToken, ws.eventId, { mode: "owned", alertsEnabled: true })).status, 200);
  });
  // @relation(US-229-AC2, scope=range_end)

  test("event scope: an event manager changes only the events they manage", async () => {
    assert.equal(
      (
        await h.call("PATCH", `/v1/events/${ws.eventId}`, {
          token: roles.event_manager!.token,
          body: { venue: "Halle 3" },
        })
      ).status,
      200,
    );
    assert.equal(
      (await h.call("PATCH", `/v1/events/${other}`, { token: roles.event_manager!.token, body: { venue: "Halle 4" } }))
        .status,
      404,
    );
    const g = await h.call("PATCH", `/v1/events/${ws.eventId}`, {
      token: roles.booth_staff!.token,
      body: { venue: "x" },
    });
    assert.equal(g.status, 403);
    assert.equal(g.json.code, "forbidden");
  });

  test("Idempotency-Key: a retried clone creates one event; the key with another body is refused", async () => {
    const key = randomUUID();
    const body = { slug: `idem-${randomUUID().slice(0, 6)}`, name: "Idem" };
    const a = await h.call("POST", `/v1/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body,
      headers: { "idempotency-key": key },
    });
    assert.equal(a.status, 201, a.text);
    const b = await h.call("POST", `/v1/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body,
      headers: { "idempotency-key": key },
    });
    assert.equal(b.status, 201);
    assert.equal(b.headers.get("idempotent-replayed"), "true");
    const evs = (await h.call("GET", "/api/events", { token: ws.ownerToken })).json as { slug: string }[];
    assert.equal(evs.filter((e) => e.slug === body.slug).length, 1, "one event");
    const c = await h.call("POST", `/v1/events/${ws.eventId}/clone`, {
      token: ws.ownerToken,
      body: { ...body, name: "Other" },
      headers: { "idempotency-key": key },
    });
    assert.equal(c.status, 422);
    assert.equal(c.json.code, "idempotency_key_reused");
    // a refused request keeps no claim: the same key works once the request is corrected
    const k2 = randomUUID();
    assert.equal(
      (
        await h.call("POST", `/v1/events/${ws.eventId}/clone`, {
          token: ws.ownerToken,
          body: { slug: body.slug, name: "Dup" },
          headers: { "idempotency-key": k2 },
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await h.call("POST", `/v1/events/${ws.eventId}/clone`, {
          token: ws.ownerToken,
          body: { slug: `${body.slug}-2`, name: "Dup" },
          headers: { "idempotency-key": k2 },
        })
      ).status,
      201,
      "the refused request left no claim",
    );
  });

  test("an OAuth access token reaches the console route with its key's principal; an API key is refused console-only actions", async () => {
    const key = await h.call("POST", "/api/api-keys", {
      token: ws.ownerToken,
      body: { name: "oauth", scopes: ["lead.capture", "lead.read"] },
    });
    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: key.json.id,
      client_secret: key.json.key,
    }).toString();
    const res = await h.app.request("/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form,
    });
    const at = ((await res.json()) as { access_token: string }).access_token;
    assert.ok(at.startsWith("lfat_"));
    const w = await h.call("POST", "/v1/devices/no-such-device/wipe", { token: at });
    assert.equal(w.status, 404, w.text); // the console route ran for this principal (not 401)
    const d = await h.call("POST", "/v1/lead-deletions", { token: at, body: { ids: [leadId] } });
    assert.equal(d.status, 403);
  });

  test("sign-up, sign-out and the sign-in link work through /v1 like the console's", async () => {
    const t = await h.login(`new-${randomUUID().slice(0, 6)}@bridge.test`);
    const s = await h.call("POST", "/v1/workspaces", { token: t, body: { name: "Via v1" } });
    assert.equal(s.status, 201, s.text);
    assert.equal(s.json.role, "owner");
    assert.equal((await h.call("POST", "/v1/workspaces", { body: { name: "anon" } })).status, 401);
    assert.equal((await h.call("POST", "/v1/sign-out", { token: t })).status, 200);
    const l = await h.call("POST", "/v1/sign-in-links", {
      body: { email: `nobody-${randomUUID().slice(0, 6)}@bridge.test` },
    });
    assert.equal(l.status, 202, l.text);
  });
});
// @relation(US-421-AC3, scope=range_end)
