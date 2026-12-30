// @relation(REQ-F-080, REQ-NF-043, REQ-NF-075, scope=file)
// Public REST API /v1 (SPEC-17): contract shape, auth
// (API keys, OAuth 2.1 client credentials, user tokens), leads (cursor pagination, filters, ETag /
// If-Match, Idempotency-Key, complement semantics), consent, CRM sync state, exports, problem+json,
// rate limits.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eraseLeadCrmData } from "../../apps/api/src/crm/erasure.ts";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
let A: Ws;
let B: Ws;

const v1 = (
  method: string,
  path: string,
  o: { token?: string; body?: unknown; headers?: Record<string, string> } = {},
) => h.call(method, path, o);
const idem = () => ({ "idempotency-key": randomUUID() });
const leadBody = (eventId: string, over: Record<string, unknown> = {}) => ({
  eventId,
  source: "manual",
  contact: {
    firstName: "Ada",
    lastName: "Api",
    email: `ada-${randomUUID().slice(0, 6)}@api.test`,
    company: "Api GmbH",
  },
  answers: { interest: ["Drives"], followup: "Offer", timeline: "< 3 months", budget: true },
  ...over,
});

async function apiKey(ws: Ws, scopes: string[], eventScopes?: string[]) {
  const r = await h.call("POST", "/api/api-keys", {
    token: ws.ownerToken,
    body: { name: `k-${randomUUID().slice(0, 4)}`, scopes, ...(eventScopes ? { eventScopes } : {}) },
  });
  assert.equal(r.status, 201, r.text);
  return { key: r.json.key as string, id: r.json.id as string };
}

before(async () => {
  h = await harness();
  A = await h.workspace("V1Alpha");
  B = await h.workspace("V1Beta");
});
after(() => h?.stop());

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("OpenAPI 3.1 contract", () => {
  test("served at /v1/openapi.json, generated from the domain schemas; every /v1 route is an operation and vice versa", async () => {
    const r = await v1("GET", "/v1/openapi.json");
    assert.equal(r.status, 200);
    const spec = r.json;
    assert.equal(spec.openapi, "3.1.0");
    assert.ok(spec.components.schemas.Lead && spec.components.schemas.LeadCreate && spec.components.schemas.Problem);
    assert.ok(spec.webhooks["lead.created"] && spec.webhooks["export.ready"]);
    const documented = new Set<string>();
    for (const [path, item] of Object.entries(spec.paths as Record<string, Record<string, unknown>>))
      for (const m of Object.keys(item)) documented.add(`${m.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ":$1")}`);
    const routes = new Set(
      h.app.routes.filter((x) => x.method !== "ALL" && x.path.startsWith("/v1/")).map((x) => `${x.method} ${x.path}`),
    );
    assert.deepEqual(
      [...routes].filter((x) => !documented.has(x)),
      [],
      "routes missing from the OpenAPI document",
    );
    assert.deepEqual(
      [...documented].filter((x) => !routes.has(x)),
      [],
      "operations without a route",
    );
    const ids = Object.values(spec.paths as Record<string, Record<string, { operationId: string }>>).flatMap((i) =>
      Object.values(i).map((o) => o.operationId),
    );
    assert.equal(new Set(ids).size, ids.length, "operationIds unique");
  });

  test("docs page is static HTML without scripts", async () => {
    const r = await v1("GET", "/v1/docs");
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type")!, /text\/html/);
    assert.ok(!/<script/i.test(r.text));
    assert.match(r.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.match(r.text, /createLead|POST/);
  });

  test("errors are RFC 9457 problem+json; unknown path 404, wrong method 405 with Allow", async () => {
    const nf = await v1("GET", "/v1/nope", { token: A.deviceKey });
    assert.equal(nf.status, 404);
    assert.match(nf.headers.get("content-type")!, /application\/problem\+json/);
    assert.deepEqual(
      Object.keys(nf.json).sort(),
      ["code", "instance", "requestId", "status", "title", "type", "detail"].sort(),
    );
    const m = await v1("PUT", "/v1/leads", { token: A.deviceKey, body: {} });
    assert.equal(m.status, 405);
    assert.match(m.headers.get("allow")!, /GET/);
    assert.match(m.headers.get("allow")!, /POST/);
    const unauth = await v1("GET", "/v1/leads");
    assert.equal(unauth.status, 401);
    assert.match(unauth.headers.get("www-authenticate")!, /Bearer/);
    const bad = await v1("GET", "/v1/leads", {
      token: "lfk_00000000000000000000000000000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    });
    assert.equal(bad.status, 401);
    assert.equal(bad.json.code, "invalid_token");
    const v = await v1("GET", "/v1/leads?limit=0", { token: A.deviceKey });
    assert.equal(v.status, 400);
    assert.equal(v.json.code, "validation_failed");
    assert.ok(v.json.errors.some((e: any) => e.path === "query.limit"));
    // Schemathesis findings: U+0000 (Postgres cannot store it) is 422; an explicit JSON null body is
    // validated (400), not read as "no body"; extreme RFC 3339 offsets are normalised, not a 500
    const nul = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: { eventId: A.eventId, notes: "a\u0000b" },
      headers: { "idempotency-key": randomUUID() },
    });
    assert.equal(nul.status, 422);
    assert.equal(nul.json.code, "unsupported_character");
    const nullBody = await h.app.request("/v1/leads", {
      method: "POST",
      headers: {
        authorization: `Bearer ${A.deviceKey}`,
        "content-type": "application/json",
        "idempotency-key": randomUUID(),
      },
      body: "null",
    });
    assert.equal(nullBody.status, 400);
    assert.equal(
      (
        await v1("GET", `/v1/leads?capturedTo=${encodeURIComponent("2000-01-01T00:00:00+23:00")}`, {
          token: A.deviceKey,
        })
      ).status,
      200,
    );
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("leads", () => {
  test("create needs an Idempotency-Key; a retry replays, another body with the same key is refused", async () => {
    const body = leadBody(A.eventId);
    const missing = await v1("POST", "/v1/leads", { token: A.deviceKey, body });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.code, "idempotency_key_required");
    const key = idem();
    const first = await v1("POST", "/v1/leads", { token: A.deviceKey, body, headers: key });
    assert.equal(first.status, 201, first.text);
    assert.equal(first.headers.get("location"), `/v1/leads/${first.json.id}`);
    assert.equal(first.headers.get("etag"), `"v${first.json.version}"`);
    assert.equal(first.json.status, "draft");
    assert.equal(first.json.consent, null, "consent is captured at the booth only");
    const again = await v1("POST", "/v1/leads", { token: A.deviceKey, body, headers: key });
    assert.equal(again.status, 201);
    assert.equal(again.json.id, first.json.id);
    assert.equal(again.headers.get("idempotent-replayed"), "true");
    const reused = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: { ...body, notes: "other" },
      headers: key,
    });
    assert.equal(reused.status, 422);
    assert.equal(reused.json.code, "idempotency_key_reused");
    const n = await h.db.read(A.tenantId, (q) =>
      q.query("select count(*)::int as n from lead where contact->>'email' = $1", [body.contact.email]),
    );
    assert.equal(n.rows[0].n, 1, "exactly one lead");
  });

  test("concurrent creates with one Idempotency-Key make one lead", async () => {
    const body = leadBody(A.eventId);
    const key = idem();
    const rs = await Promise.all(
      Array.from({ length: 6 }, () => v1("POST", "/v1/leads", { token: A.deviceKey, body, headers: key })),
    );
    assert.ok(
      rs.every((r) => r.status === 201),
      rs.map((r) => r.status).join(","),
    );
    assert.equal(new Set(rs.map((r) => r.json.id)).size, 1);
  });

  test("create validates the event, the answers and completion; a completed lead reaches the CRM", async () => {
    const unknown = await v1("POST", "/v1/leads", { token: A.deviceKey, body: leadBody(B.eventId), headers: idem() });
    assert.equal(unknown.status, 422);
    assert.equal(unknown.json.code, "unknown_event");
    const badAnswer = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: leadBody(A.eventId, { answers: { nope: "x" } }),
      headers: idem(),
    });
    assert.equal(badAnswer.status, 422);
    assert.equal(badAnswer.json.code, "invalid_answers");
    const incomplete = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: leadBody(A.eventId, { answers: {}, completedAt: new Date().toISOString() }),
      headers: idem(),
    });
    assert.equal(incomplete.status, 422);
    assert.equal(incomplete.json.code, "required_answers_missing");
    const extra = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: { ...leadBody(A.eventId), cardImage: "data:x" },
      headers: idem(),
    });
    assert.equal(extra.status, 400, "unknown properties are refused");
    const done = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: leadBody(A.eventId, { completedAt: new Date().toISOString() }),
      headers: idem(),
    });
    assert.equal(done.status, 201, done.text);
    const synced = await h.until(async () => {
      const s = await v1("GET", `/v1/leads/${done.json.id}/sync`, { token: A.deviceKey });
      return s.json.crm.status === "synced" ? s : null;
    });
    assert.equal(synced!.json.leadStatus, "synced");
    assert.ok(synced!.json.crm.crmId);
    const audit = await h.db.read(A.tenantId, (q) =>
      q.query("select diff from audit_log where entity = 'lead' and entity_id = $1 and action = 'lead.captured'", [
        done.json.id,
      ]),
    );
    assert.equal(audit.rows[0].diff.via, "api");
  });

  test("get: ETag and If-None-Match; consent and sync views; invisible leads are 404", async () => {
    const c = await v1("POST", "/v1/leads", { token: A.deviceKey, body: leadBody(A.eventId), headers: idem() });
    const g = await v1("GET", `/v1/leads/${c.json.id}`, { token: A.deviceKey });
    assert.equal(g.status, 200);
    const etag = g.headers.get("etag")!;
    const nm = await v1("GET", `/v1/leads/${c.json.id}`, { token: A.deviceKey, headers: { "if-none-match": etag } });
    assert.equal(nm.status, 304);
    const none = await v1("GET", `/v1/leads/${c.json.id}/consent`, { token: A.deviceKey });
    assert.equal(none.json.given, false);
    const booth = h.lead(A.eventId, {
      consent: {
        marketingEmail: true,
        capturedAt: "2026-11-27T10:00:00.000Z",
        noticeVersion: "consent-text-v1-en",
        language: "en",
      },
    });
    assert.equal((await v1("PUT", `/api/leads/${booth.id}`, { token: A.deviceKey, body: booth })).status, 200);
    const consent = await v1("GET", `/v1/leads/${booth.id}/consent`, { token: A.deviceKey });
    // marketingEmail is the derived permission; a booth tick without the DOI click is false
    assert.deepEqual(consent.json, {
      leadId: booth.id,
      given: true,
      marketingEmail: false,
      partnerShare: null,
      capturedAt: "2026-11-27T10:00:00.000Z",
      noticeVersion: "consent-text-v1-en",
      language: "en",
      hasSignature: false,
    });
    for (const path of [`/v1/leads/${c.json.id}`, `/v1/leads/${c.json.id}/consent`, `/v1/leads/${c.json.id}/sync`]) {
      assert.equal((await v1("GET", path, { token: B.deviceKey })).status, 404, `${path} from another tenant`);
    }
    assert.equal((await v1("GET", `/v1/leads/${randomUUID()}`, { token: A.deviceKey })).status, 404);
  });

  test("update: If-Match required (428) and checked (412); fill_empty complements, overwrite replaces; applied/skipped", async () => {
    const c = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: leadBody(A.eventId, { contact: { lastName: "Keep", email: "keep@api.test" } }),
      headers: idem(),
    });
    const id = c.json.id;
    const etag = c.headers.get("etag")!;
    assert.equal(
      (await v1("PATCH", `/v1/leads/${id}`, { token: A.deviceKey, body: { contact: { city: "Hannover" } } })).status,
      428,
    );
    assert.equal(
      (
        await v1("PATCH", `/v1/leads/${id}`, {
          token: A.deviceKey,
          body: { contact: { city: "Hannover" } },
          headers: { "if-match": '"v999"' },
        })
      ).status,
      412,
    );
    const fill = await v1("PATCH", `/v1/leads/${id}`, {
      token: A.deviceKey,
      body: { contact: { city: "Hannover", lastName: "Other" }, notes: "met at booth" },
      headers: { "if-match": etag },
    });
    assert.equal(fill.status, 200, fill.text);
    assert.deepEqual(fill.json.applied.sort(), ["contact.city", "notes"]);
    assert.deepEqual(fill.json.skipped, ["contact.lastName"]);
    assert.equal(fill.json.contact.lastName, "Keep");
    assert.equal(fill.json.contact.city, "Hannover");
    assert.ok(fill.json.version > c.json.version);
    const stale = await v1("PATCH", `/v1/leads/${id}`, {
      token: A.deviceKey,
      body: { notes: "x" },
      headers: { "if-match": etag },
    });
    assert.equal(stale.status, 412, "the old ETag no longer matches");
    assert.equal(stale.headers.get("etag"), fill.headers.get("etag"));
    const over = await v1("PATCH", `/v1/leads/${id}`, {
      token: A.deviceKey,
      body: { policy: "overwrite", contact: { lastName: "Other", city: null } },
      headers: { "if-match": fill.headers.get("etag")! },
    });
    assert.equal(over.status, 200, over.text);
    assert.equal(over.json.contact.lastName, "Other");
    assert.equal(over.json.contact.city, undefined);
    // the server write is stamped on the field clocks above everything on the row
    const clocks = await h.db.read(A.tenantId, (q) => q.query("select field_hlc from lead where id = $1", [id]));
    assert.ok(clocks.rows[0].field_hlc["contact.lastName"]);
    const complete = await v1("PATCH", `/v1/leads/${id}`, {
      token: A.deviceKey,
      body: { complete: true },
      headers: { "if-match": "*" },
    });
    assert.equal(complete.status, 200, complete.text);
    assert.ok(complete.json.completedAt);
    assert.equal(complete.json.status, "captured");
    await h.until(
      async () => (await v1("GET", `/v1/leads/${id}/sync`, { token: A.deviceKey })).json.crm.status === "synced",
    );
  });

  test("ownership: an API key changes only leads it captured; a manager changes all; viewers none", async () => {
    const other = await apiKey(A, ["lead.capture", "lead.read", "event.read"]);
    const c = await v1("POST", "/v1/leads", { token: A.deviceKey, body: leadBody(A.eventId), headers: idem() });
    const r = await v1("PATCH", `/v1/leads/${c.json.id}`, {
      token: other.key,
      body: { notes: "x" },
      headers: { "if-match": "*" },
    });
    assert.equal(r.status, 403);
    const owner = await v1("PATCH", `/v1/leads/${c.json.id}`, {
      token: A.ownerToken,
      body: { notes: "by owner" },
      headers: { "if-match": "*" },
    });
    assert.equal(owner.status, 200, owner.text);
    const viewerEmail = `viewer-${randomUUID().slice(0, 6)}@v1alpha.test`;
    assert.equal(
      (await h.call("POST", "/api/members", { token: A.ownerToken, body: { email: viewerEmail, role: "viewer" } }))
        .status,
      201,
    );
    const viewer = await h.login(viewerEmail, false);
    assert.equal((await v1("GET", `/v1/leads/${c.json.id}`, { token: viewer })).status, 200, "viewers read");
    assert.equal(
      (
        await v1("PATCH", `/v1/leads/${c.json.id}`, {
          token: viewer,
          body: { notes: "v" },
          headers: { "if-match": "*" },
        })
      ).status,
      403,
    );
    assert.equal(
      (await v1("POST", "/v1/leads", { token: viewer, body: leadBody(A.eventId), headers: idem() })).status,
      403,
    );
  });

  test("event-scoped keys see and write only their events; booth staff see only their own leads", async () => {
    const ev2 = await h.call("POST", "/api/events", {
      token: A.ownerToken,
      body: {
        slug: `second-${randomUUID().slice(0, 4)}`,
        name: "Second",
        questionnaire: { id: "q2", title: "Q2", questions: [] },
      },
    });
    const scoped = await apiKey(A, ["lead.capture", "lead.read", "event.read"], [ev2.json.id]);
    const inOther = await v1("POST", "/v1/leads", { token: A.deviceKey, body: leadBody(A.eventId), headers: idem() });
    assert.equal((await v1("GET", `/v1/leads/${inOther.json.id}`, { token: scoped.key })).status, 404);
    assert.equal(
      (await v1("POST", "/v1/leads", { token: scoped.key, body: leadBody(A.eventId), headers: idem() })).json.code,
      "unknown_event",
    );
    const list = await v1("GET", "/v1/leads?limit=200", { token: scoped.key });
    assert.ok(list.json.data.every((l: any) => l.eventId === ev2.json.id));
    const events = await v1("GET", "/v1/events", { token: scoped.key });
    assert.deepEqual(
      events.json.data.map((e: any) => e.id),
      [ev2.json.id],
    );
    assert.equal((await v1("GET", `/v1/events/${A.eventId}`, { token: scoped.key })).status, 404);
    const staffEmail = `staff-${randomUUID().slice(0, 6)}@v1alpha.test`;
    await h.call("POST", "/api/members", { token: A.ownerToken, body: { email: staffEmail, role: "booth_staff" } });
    const staff = await h.login(staffEmail, false);
    const mine = await v1("POST", "/v1/leads", { token: staff, body: leadBody(A.eventId), headers: idem() });
    assert.equal(mine.status, 201, mine.text);
    const staffList = await v1("GET", "/v1/leads?limit=200", { token: staff });
    assert.deepEqual(
      staffList.json.data.map((l: any) => l.id),
      [mine.json.id],
    );
  });

  test("list: cursor pagination over many leads has no gaps or repeats, in both sort orders; filters", async () => {
    const ws = await h.workspace("V1Paging");
    const T0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 - 86_400_000 + 36_000_000; // yesterday 10:00 UTC
    const at = (sec: number) => new Date(T0 + sec * 1000).toISOString().replace(".000Z", "");
    const ids: string[] = [];
    for (let i = 0; i < 23; i++) {
      const r = await v1("POST", "/v1/leads", {
        token: ws.deviceKey,
        body: leadBody(ws.eventId, {
          capturedAt: new Date(T0 + (i % 5) * 1000).toISOString(),
          ...(i % 3 === 0 ? { source: "qr" } : {}),
        }),
        headers: idem(),
      });
      assert.equal(r.status, 201, r.text);
      ids.push(r.json.id);
    }
    for (const sort of ["-capturedAt", "updatedAt"]) {
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      // the change feed always hands out a cursor (poll with it); it shows finished transactions only,
      // so a page can be empty for a moment while another transaction is open
      const end = Date.now() + 10_000;
      do {
        const r = await v1("GET", `/v1/leads?limit=5&sort=${sort}${cursor ? `&cursor=${cursor}` : ""}`, {
          token: ws.deviceKey,
        });
        assert.equal(r.status, 200, r.text);
        seen.push(...r.json.data.map((l: any) => l.id));
        cursor = r.json.nextCursor;
        pages++;
        if (sort === "updatedAt" && !r.json.data.length) await new Promise((x) => setTimeout(x, 100));
      } while (cursor && pages < 400 && (sort !== "updatedAt" || (seen.length < 23 && Date.now() < end)));
      assert.equal(seen.length, 23, sort);
      assert.deepEqual(new Set(seen), new Set(ids), sort);
    }
    const qr = await v1("GET", "/v1/leads?source=qr&limit=200", { token: ws.deviceKey });
    assert.equal(qr.json.data.length, 8);
    const pend = await v1("GET", "/v1/leads?crmStatus=pending&status=draft&limit=200", { token: ws.deviceKey });
    assert.equal(pend.json.data.length, 23);
    const window = await v1(
      "GET",
      `/v1/leads?capturedFrom=${encodeURIComponent(`${at(2)}Z`)}&capturedTo=${encodeURIComponent(`${at(4)}Z`)}&limit=200`,
      { token: ws.deviceKey },
    );
    assert.ok(window.json.data.every((l: any) => l.capturedAt >= at(2) && l.capturedAt < at(4)));
    assert.ok(window.json.data.length > 0);
    const wrong = await v1(
      "GET",
      `/v1/leads?sort=updatedAt&cursor=${(await v1("GET", "/v1/leads?limit=1", { token: ws.deviceKey })).json.nextCursor}`,
      { token: ws.deviceKey },
    );
    assert.equal(wrong.status, 422, "a cursor of the other sort order is refused");
    assert.equal((await v1("GET", "/v1/leads?cursor=garbage", { token: ws.deviceKey })).json.code, "invalid_cursor");
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("events and questionnaires", () => {
  test("list, get and create events; questionnaires of visible events", async () => {
    const created = await v1("POST", "/v1/events", {
      token: A.ownerToken,
      body: {
        slug: `api-${randomUUID().slice(0, 6)}`,
        name: "API Fair",
        questionnaire: {
          id: "qq",
          title: "API Q",
          questions: [{ id: "a", label: "A?", type: "boolean", required: true }],
        },
      },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(
      (
        await v1("POST", "/v1/events", {
          token: A.deviceKey,
          body: { slug: "x", name: "x", questionnaire: { id: "q", title: "t", questions: [] } },
        })
      ).status,
      403,
      "API keys cannot create events (integration role)",
    );
    const ev = await v1("GET", `/v1/events/${created.json.id}`, { token: A.deviceKey });
    assert.equal(ev.json.questionnaireId, created.json.questionnaireId);
    const q = await v1("GET", `/v1/questionnaires/${created.json.questionnaireId}`, { token: A.deviceKey });
    assert.equal(q.status, 200);
    assert.equal(q.json.definition.title, "API Q");
    assert.deepEqual(q.json.eventIds, [created.json.id]);
    assert.equal(
      (await v1("GET", `/v1/questionnaires/${created.json.questionnaireId}?version=2`, { token: A.deviceKey })).status,
      404,
    );
    assert.equal(
      (await v1("GET", `/v1/questionnaires/${created.json.questionnaireId}`, { token: B.deviceKey })).status,
      404,
    );
    const list = await v1("GET", "/v1/questionnaires", { token: A.deviceKey });
    assert.ok(list.json.data.some((x: any) => x.id === created.json.questionnaireId));
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("exports", () => {
  test("asynchronous export: queued, ready, downloadable for its requester; other tenants and principals 404", async () => {
    const c = await v1("POST", "/v1/leads", {
      token: A.deviceKey,
      body: leadBody(A.eventId, { contact: { lastName: "Exportiert", email: "exp@api.test" } }),
      headers: idem(),
    });
    assert.equal(c.status, 201);
    const e = await v1("POST", "/v1/exports", { token: A.deviceKey, body: { format: "csv", eventId: A.eventId } });
    assert.equal(e.status, 202, e.text);
    assert.equal(e.json.status, "pending");
    const ready = await h.until(async () => {
      const r = await v1("GET", `/v1/exports/${e.json.id}`, { token: A.deviceKey });
      return r.json.status === "ready" ? r : null;
    });
    assert.ok(ready!.json.rowCount >= 1);
    const f = await v1("GET", ready!.json.fileUrl, { token: A.deviceKey });
    assert.equal(f.status, 200);
    assert.match(f.headers.get("content-type")!, /text\/csv/);
    assert.match(f.text, /Exportiert/);
    assert.equal((await v1("GET", ready!.json.fileUrl, { token: B.deviceKey })).status, 404);
    const otherKey = await apiKey(A, ["lead.export"]);
    assert.equal(
      (await v1("GET", `/v1/exports/${e.json.id}`, { token: otherKey.key })).status,
      404,
      "only the requester (or owner/admin)",
    );
    assert.equal((await v1("GET", `/v1/exports/${e.json.id}`, { token: A.ownerToken })).status, 200);
    const xlsx = await v1("POST", "/v1/exports", { token: A.deviceKey, body: { format: "xlsx" }, headers: idem() });
    assert.equal(xlsx.status, 202);
    await h.until(
      async () => (await v1("GET", `/v1/exports/${xlsx.json.id}`, { token: A.deviceKey })).json.status === "ready",
    );
    const x = await v1("GET", `/v1/exports/${xlsx.json.id}/file`, { token: A.deviceKey });
    assert.equal(x.buf.subarray(0, 2).toString(), "PK");
    // expiry: the file is purged and 410
    await h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update api_export set expires_at = now() - interval '1 second' where id = $1", [xlsx.json.id]),
    );
    assert.equal((await v1("GET", `/v1/exports/${xlsx.json.id}/file`, { token: A.deviceKey })).status, 410);
    const purged = await h.db.read(A.tenantId, (q) =>
      q.query("select content, status from api_export where id = $1", [xlsx.json.id]),
    );
    assert.deepEqual([purged.rows[0].content, purged.rows[0].status], [null, "expired"]);
    assert.equal(
      (await v1("POST", "/v1/exports", { token: A.deviceKey, body: { format: "csv", eventId: B.eventId } })).status,
      422,
    );
    // erasure: every export file holding the lead goes with it
    const erased = await h.db.command({ tenantId: A.tenantId, actor: { type: "system", id: "erasure" } }, (tx) =>
      eraseLeadCrmData(tx, c.json.id),
    );
    assert.ok(erased.exports >= 2, `exports erased: ${erased.exports}`);
    assert.equal((await v1("GET", `/v1/exports/${e.json.id}`, { token: A.deviceKey })).status, 404);
    assert.equal(
      (await v1("GET", `/v1/exports/${xlsx.json.id}`, { token: A.deviceKey })).status,
      404,
      "the expired one too",
    );
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(TST-040, REQ-F-080, scope=range_start)
describe("OAuth 2.1 client credentials", () => {
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const token = (body: string, headers: Record<string, string> = {}) =>
    h.app.request("/v1/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body,
    });

  test("token by client_secret_post and client_secret_basic; scope narrowing; revocation applies at once", async () => {
    const k = await apiKey(A, ["lead.read", "event.read", "lead.capture"]);
    const r1 = await token(
      form({ grant_type: "client_credentials", client_id: k.id, client_secret: k.key, scope: "lead.read" }),
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("cache-control"), "no-store");
    const t1 = (await r1.json()) as any;
    assert.equal(t1.token_type, "Bearer");
    assert.equal(t1.scope, "lead.read");
    assert.ok(t1.access_token.startsWith("lfat_"));
    assert.equal((await v1("GET", "/v1/leads?limit=1", { token: t1.access_token })).status, 200);
    assert.equal(
      (await v1("GET", "/v1/events", { token: t1.access_token })).status,
      403,
      "scope narrowed to lead.read",
    );
    const basic = Buffer.from(`${encodeURIComponent(k.id)}:${encodeURIComponent(k.key)}`).toString("base64");
    const r2 = await token(form({ grant_type: "client_credentials" }), { authorization: `Basic ${basic}` });
    assert.equal(r2.status, 200);
    const t2 = (await r2.json()) as any;
    assert.deepEqual(t2.scope.split(" ").sort(), ["event.read", "lead.capture", "lead.read"]);
    assert.equal(
      (await v1("GET", "/v1/leads", { token: t2.access_token, headers: { "x-tenant-id": B.tenantId } })).status,
      403,
      "token bound to its tenant",
    );
    assert.equal((await h.call("DELETE", `/api/api-keys/${k.id}`, { token: A.ownerToken })).status, 200);
    assert.equal(
      (await v1("GET", "/v1/leads?limit=1", { token: t2.access_token })).status,
      401,
      "revoked key: its tokens stop working",
    );
  });

  test("errors: unsupported_grant_type, invalid_client, invalid_scope, tampered token", async () => {
    const k = await apiKey(A, ["lead.read"]);
    const e = async (r: Response) => ({ status: r.status, ...((await r.json()) as any) });
    assert.deepEqual(
      (await e(await token(form({ grant_type: "password", client_id: k.id, client_secret: k.key })))).error,
      "unsupported_grant_type",
    );
    const wrong = await e(
      await token(
        form({ grant_type: "client_credentials", client_id: k.id, client_secret: `${k.key.slice(0, -2)}xx` }),
      ),
    );
    assert.deepEqual([wrong.status, wrong.error], [401, "invalid_client"]);
    const mismatch = await e(
      await token(form({ grant_type: "client_credentials", client_id: randomUUID(), client_secret: k.key })),
    );
    assert.deepEqual([mismatch.status, mismatch.error], [401, "invalid_client"]);
    const scope = await e(
      await token(
        form({
          grant_type: "client_credentials",
          client_id: k.id,
          client_secret: k.key,
          scope: "lead.read lead.export",
        }),
      ),
    );
    assert.deepEqual([scope.status, scope.error], [400, "invalid_scope"]);
    const ok = (await (
      await token(form({ grant_type: "client_credentials", client_id: k.id, client_secret: k.key }))
    ).json()) as any;
    const [hdr, payload, sig] = ok.access_token.slice(5).split(".");
    const forged = JSON.parse(Buffer.from(payload, "base64url").toString());
    forged.scope = "lead.read lead.export webhook.manage";
    const tampered = `lfat_${hdr}.${Buffer.from(JSON.stringify(forged)).toString("base64url")}.${sig}`;
    assert.equal((await v1("GET", "/v1/leads", { token: tampered })).status, 401);
    const meta = await h.call("GET", "/.well-known/oauth-authorization-server");
    assert.deepEqual(meta.json.grant_types_supported, ["client_credentials"]);
  });
});
// @relation(TST-040, REQ-F-080, scope=range_end)

// @relation(REQ-NF-075, scope=range_start)
describe("rate limits per key", () => {
  test("token bucket per key: 429 with Retry-After and RateLimit headers; other keys unaffected", async () => {
    let now = 1_000_000;
    const small = await harness({
      app: {
        v1: {
          limits: { perKey: { capacity: 5, ratePerSec: 1 }, perTenant: { capacity: 1000, ratePerSec: 1000 } },
          now: () => now,
        },
      },
    });
    try {
      const ws = await small.workspace("V1Rate");
      const statuses: number[] = [];
      let last: Awaited<ReturnType<typeof small.call>> | null = null;
      for (let i = 0; i < 7; i++) {
        last = await small.call("GET", "/v1/events", { token: ws.deviceKey });
        statuses.push(last.status);
      }
      assert.deepEqual(statuses, [200, 200, 200, 200, 200, 429, 429]);
      assert.equal(last!.headers.get("retry-after"), "1");
      assert.equal(last!.headers.get("ratelimit-limit"), "5");
      assert.equal(last!.headers.get("ratelimit-remaining"), "0");
      assert.equal(last!.json.code, "rate_limited");
      const other = await small.call("POST", "/api/api-keys", {
        token: ws.ownerToken,
        body: { name: "other", scopes: ["event.read"] },
      });
      assert.equal(
        (await small.call("GET", "/v1/events", { token: other.json.key })).status,
        200,
        "buckets are per key",
      );
      now += 2_000;
      const again = await small.call("GET", "/v1/events", { token: ws.deviceKey });
      assert.equal(again.status, 200, "refilled at 1/s");
      assert.equal(again.headers.get("ratelimit-remaining"), "1", "2 s at 1/s refilled 2 tokens, 1 used");
    } finally {
      await small.stop();
    }
  });
});
// @relation(REQ-NF-075, scope=range_end)
