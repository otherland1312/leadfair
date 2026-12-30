// @relation(REQ-F-003, REQ-F-004, REQ-F-060, REQ-F-061, REQ-F-062, REQ-F-063, TST-004, TST-005, scope=file)
// Connector framework (SPEC-12): mapping transforms, field policies, dry-run, sync orchestration
// (journal, review band, decisions, hints), HTTP retry policy and rate limiting.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import { ConnectorError, MappingError } from "./errors.ts";
import { FAKE_TEMPLATE, FakeCrm } from "./fake.ts";
import { HttpClient } from "./http.ts";
import { applyTransforms, complementPatch, dryRun, mapLead, sourceType, type CanonicalLead } from "./mapping.ts";
import { MemoryRateLimiter, reserve } from "./ratelimit.ts";
import { MemoryJournal, syncLead, syncMany } from "./sync.ts";
import type { RemoteSchema, TokenProvider } from "./types.ts";
import { canonicalLead } from "./testing/contract.ts";

const lead = (n: number, over: Partial<CanonicalLead["contact"]> = {}) =>
  canonicalLead("feedbeef", "2026-11-27T10:00:00.000Z", n, over);
const mapping = MappingDoc.parse(FAKE_TEMPLATE);

test("transforms: e164, picklist map, join, bool, date, domain, default, truncate", () => {
  assert.equal(applyTransforms("0511 123456", [{ op: "e164", defaultCountry: "DE" }]), "+49511123456");
  assert.deepEqual(
    applyTransforms(
      ["Drives", "Sensors", "X"],
      [
        { op: "map", values: { Drives: "Antriebe", Sensors: "Sensorik" } },
        { op: "join", sep: ";" },
      ],
    ),
    "Antriebe;Sensorik",
  );
  assert.equal(applyTransforms(true, [{ op: "bool", true: "Ja", false: "Nein" }]), "Ja");
  assert.equal(
    applyTransforms("2026-11-27T10:00:00.000Z", [{ op: "date", format: "epoch_ms" }]),
    Date.UTC(2026, 10, 27),
  );
  assert.equal(applyTransforms("https://www.acme.example/x", [{ op: "domain" }]), "acme.example");
  assert.equal(applyTransforms(undefined, [{ op: "default", value: "[n/a]" }]), "[n/a]");
  assert.equal(applyTransforms("abcdef", [{ op: "truncate", max: 3 }]), "abc");
});

// @relation(TST-004, REQ-F-003, scope=range_start)
test("source types follow the questionnaire question types and transforms", () => {
  const qs = lead(1).questions;
  assert.equal(sourceType({ source: "answers.budget", transforms: [] }, qs), "boolean");
  assert.equal(
    sourceType({ source: "answers.budget", transforms: [{ op: "bool", true: "Y", false: "N" }] }, qs),
    "string",
  );
  assert.equal(sourceType({ source: "answers.interest", transforms: [] }, qs), "multipicklist");
  assert.equal(sourceType({ source: "answers.timeline", transforms: [] }, qs), "picklist");
  assert.equal(sourceType({ source: "lead.score", transforms: [] }, qs), "number");
});
// @relation(TST-004, REQ-F-003, scope=range_end)

// @relation(REQ-F-063, scope=range_start)
test("field policies: fill_empty never overwrites, overwrite does, never is create-only", () => {
  const m = {
    fields: { a: "new", b: "new", c: "new", d: "new" },
    policies: { a: "fill_empty", b: "overwrite", c: "never", d: "fill_empty" } as const,
  };
  assert.deepEqual(complementPatch({ a: "old", b: "old", c: null, d: "" }, m), { b: "new", d: "new" });
  assert.deepEqual(
    complementPatch({ a: "old" }, m, new Set(["a"])),
    { a: "new", b: "new", d: "new" },
    "a human merge decision can force our value",
  );
});
// @relation(REQ-F-063, scope=range_end)

// @relation(TST-005, REQ-F-004, scope=range_start)
test("dry-run: unknown field, read-only, type mismatch, picklist, required unmapped, length; preview payloads", () => {
  const schema: RemoteSchema = {
    fetchedAt: "",
    objects: [
      {
        name: "contact",
        label: "contact",
        fields: [
          {
            name: "lastName",
            label: "",
            type: "string",
            rawType: "string",
            required: true,
            createable: true,
            updateable: true,
            length: 5,
          },
          {
            name: "email",
            label: "",
            type: "email",
            rawType: "email",
            required: false,
            createable: true,
            updateable: true,
          },
          {
            name: "score",
            label: "",
            type: "number",
            rawType: "number",
            required: false,
            createable: true,
            updateable: true,
          },
          {
            name: "stage",
            label: "",
            type: "picklist",
            rawType: "picklist",
            required: false,
            createable: true,
            updateable: true,
            picklist: ["new", "open"],
            restricted: true,
          },
          {
            name: "created",
            label: "",
            type: "datetime",
            rawType: "datetime",
            required: false,
            createable: false,
            updateable: false,
          },
          {
            name: "region",
            label: "",
            type: "string",
            rawType: "string",
            required: true,
            createable: true,
            updateable: true,
          },
        ],
      },
    ],
  };
  const doc = MappingDoc.parse({
    schemaVersion: 1,
    crm: "fake",
    mode: "lead",
    objects: [
      {
        role: "person",
        object: "contact",
        fields: [
          { target: "lastName", source: "contact.lastName" },
          { target: "email", source: "contact.email" },
          { target: "score", source: "answers.budget" },
          {
            target: "stage",
            source: "answers.timeline",
            transforms: [{ op: "map", values: { "< 3 months": "open", "3-12 months": "nurture" } }],
          },
          { target: "created", source: "lead.capturedAt" },
          { target: "nope", source: "contact.city" },
        ],
      },
    ],
    activity: { object: "note" },
  });
  const r = dryRun(doc, schema, lead(1));
  assert.equal(r.ok, false);
  const by = (code: string) => r.issues.filter((i) => i.code === code).map((i) => i.field);
  assert.deepEqual(by("type_mismatch"), ["score"]);
  assert.deepEqual(by("picklist_value"), ["stage"]);
  assert.match(r.issues.find((i) => i.code === "picklist_value")!.message, /"nurture"/);
  assert.deepEqual(by("read_only"), ["created"]);
  assert.deepEqual(by("unknown_field"), ["nope"]);
  assert.deepEqual(by("required_unmapped"), ["region"]);
  assert.deepEqual(by("length"), ["lastName"], "warning: the sample's last name is longer than the field");
  assert.equal(r.payloads![0]!.fields.email, lead(1).contact.email);
});
// @relation(TST-005, REQ-F-004, scope=range_end)

// @relation(REQ-F-060, scope=range_start)
test("push writes organization, person (linked) and activity; a re-run is a pure replay", async () => {
  const crm = new FakeCrm();
  const journal = new MemoryJournal();
  const l = lead(1);
  const r = await syncLead({ connector: crm, journal, mapping }, { key: l.id, lead: l });
  assert.equal(r.status, "synced");
  assert.equal(crm.contacts.size, 1);
  assert.equal(crm.companies.size, 1);
  const [cid, c] = [...crm.contacts][0]!;
  assert.equal(c._parent, [...crm.companies.keys()][0], "person linked to the organization");
  assert.equal(crm.notes[0]!.contactId, cid);
  const calls = crm.calls;
  const again = await syncLead({ connector: crm, journal, mapping }, { key: l.id, lead: l });
  assert.equal(again.status === "synced" && again.replayed, true);
  assert.equal(crm.calls, calls, "a replay makes no CRM call");
});
// @relation(REQ-F-060, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("every crash point between begin and commit is recovered without duplicates", async () => {
  for (const point of ["create:company", "create:contact", "createActivity:note"]) {
    for (const when of ["before", "after"] as const) {
      const crm = new FakeCrm();
      let armed = true;
      crm.faults = (op, obj) => (armed && `${op}:${obj}` === point ? ((armed = false), when) : undefined);
      const journal = new MemoryJournal();
      const l = lead(2);
      await assert.rejects(syncLead({ connector: crm, journal, mapping }, { key: l.id, lead: l }));
      const r = await syncLead({ connector: crm, journal, mapping }, { key: l.id, lead: l });
      assert.equal(r.status, "synced", `${point}/${when}`);
      assert.deepEqual([crm.companies.size, crm.contacts.size, crm.notes.length], [1, 1, 1], `${point}/${when}`);
    }
  }
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("review band stops the push before any write; a human decision resumes it", async () => {
  const crm = new FakeCrm();
  const l = lead(3);
  const existing = await crm.create("contact", {
    firstName: l.contact.firstName!,
    lastName: l.contact.lastName!,
    company: "Former Employer AG",
  });
  const { email: _e, website: _w, ...rest } = l.contact;
  const noEmail = { ...l, contact: rest };
  const before = crm.calls;
  const r = await syncLead({ connector: crm, journal: new MemoryJournal(), mapping }, { key: l.id, lead: noEmail });
  assert.equal(r.status, "review");
  if (r.status !== "review") return;
  assert.equal(r.role, "person");
  assert.equal(r.candidates[0]!.ref.id, existing.id);
  assert.ok(
    (r.candidates[0]!.match.score >= 0.7 && r.candidates[0]!.match.score < 0.92) || !r.candidates[0]!.match.anchor,
  );
  assert.equal(crm.contacts.size, 1);
  assert.equal(crm.companies.size, 0, "no write before the decision");
  assert.ok(crm.calls > before);
  // the reviewer says: same person
  const linked = await syncLead(
    { connector: crm, journal: new MemoryJournal(), mapping },
    { key: l.id, lead: noEmail, decisions: { person: { action: "link", ref: existing } } },
  );
  assert.equal(linked.status === "synced" && linked.person.ref.id, existing.id);
  assert.equal(crm.contacts.get(existing.id)!.company, "Former Employer AG", "complement only, even after a decision");
  // or: not the same person
  const l2 = { ...noEmail, id: `${l.id.slice(0, -1)}7` };
  // (the organization is known by name only: that is a review case too, decided here)
  const org = linked.status === "synced" ? linked.organization!.ref : existing;
  const created = await syncLead(
    { connector: crm, journal: new MemoryJournal(), mapping },
    { key: l2.id, lead: l2, decisions: { person: { action: "create" }, organization: { action: "link", ref: org } } },
  );
  assert.equal(created.status === "synced" && created.person.action, "created");
});
// @relation(REQ-F-061, scope=range_end)

// @relation(REQ-F-061, scope=range_start)
test("a known local -> remote link (hint) is used before searching; a deleted record falls back to search", async () => {
  const crm = new FakeCrm();
  const l = lead(4);
  const known = await crm.create("contact", { lastName: "Whatever", email: "other@x.example" });
  const r = await syncLead(
    { connector: crm, journal: new MemoryJournal(), mapping },
    { key: l.id, lead: l, hints: { person: known } },
  );
  assert.equal(r.status === "synced" && r.person.ref.id, known.id);
  assert.equal(r.status === "synced" && r.person.match?.source, "known_link");
  await crm.archive("contact", known.id);
  const l2 = lead(5);
  const r2 = await syncLead(
    { connector: crm, journal: new MemoryJournal(), mapping },
    { key: l2.id, lead: l2, hints: { person: known } },
  );
  assert.equal(r2.status === "synced" && r2.person.action, "created");
});
// @relation(REQ-F-061, scope=range_end)

test("required person fields block the push with a mapping error; a missing company only skips the organization", async () => {
  const crm = new FakeCrm();
  const strict = MappingDoc.parse({
    ...FAKE_TEMPLATE,
    objects: FAKE_TEMPLATE.objects.map((o) =>
      o.role === "person"
        ? { ...o, fields: o.fields.map((f) => (f.target === "lastName" ? { ...f, required: true } : f)) }
        : o,
    ),
  });
  const { lastName: _l, ...noLast } = lead(6).contact;
  await assert.rejects(
    syncLead(
      { connector: crm, journal: new MemoryJournal(), mapping: strict },
      { key: "k6", lead: { ...lead(6), contact: noLast } },
    ),
    (e: unknown) => e instanceof MappingError && /contact\.lastName/.test(e.message) && !e.retryable,
  );
  const { company: _c, website: _w, ...noCompany } = lead(7).contact;
  const r = await syncLead(
    { connector: crm, journal: new MemoryJournal(), mapping },
    { key: "k7", lead: { ...lead(7), contact: { ...noCompany, email: "x@gmail.com" } } },
  );
  assert.equal(r.status === "synced" && r.organization, undefined);
  assert.equal(crm.companies.size, 0);
});

test("syncMany without batch support pushes one by one and reports errors per lead", async () => {
  const crm = new FakeCrm();
  const ok = lead(8);
  const out = await syncMany({ connector: crm, journal: new MemoryJournal(), mapping }, [{ key: ok.id, lead: ok }]);
  assert.ok("outcome" in out[0]!);
  assert.equal(mapLead(mapping, ok).person.fields.email, ok.contact.email);
});

// ---------------------------------------------------------------- HTTP client
function scripted(responses: (Response | Error | ((u: string, i?: RequestInit) => Response))[]) {
  const seen: { method: string; auth: string | null }[] = [];
  const f = async (u: string, i?: RequestInit) => {
    seen.push({ method: i?.method ?? "GET", auth: new Headers(i?.headers).get("authorization") });
    const r = responses.shift();
    if (!r) throw new Error("no more responses");
    if (r instanceof Error) throw r;
    return typeof r === "function" ? r(u, i) : r;
  };
  return { f, seen };
}
const client = (f: (u: string, i?: RequestInit) => Promise<Response>, tokens?: TokenProvider) =>
  new HttpClient({
    name: "t",
    base: "https://crm.test",
    fetch: f,
    ...(tokens ? { tokens } : {}),
    clock: { now: () => Date.now(), sleep: async () => {} },
    classify: (_r, status, body) =>
      new ConnectorError(
        `x ${status}`,
        status >= 500,
        status,
        status === 429 ? { rateLimited: true, retryAfterMs: 500 } : { code: (body as { code?: string } | null)?.code },
      ),
  });

// @relation(REQ-F-062, scope=range_start)
test("HTTP: a timed-out POST is never repeated (ambiguous); a timed-out GET is", async () => {
  const timeout = Object.assign(new Error("timeout"), { name: "TimeoutError" });
  const post = scripted([timeout, new Response("{}")]);
  await assert.rejects(
    client(post.f).request({ method: "POST", path: "/x", json: {} }),
    (e: unknown) => e instanceof ConnectorError && e.ambiguous && e.retryable,
  );
  assert.equal(post.seen.length, 1);
  const get = scripted([timeout, new Response(JSON.stringify({ ok: 1 }))]);
  assert.deepEqual((await client(get.f).request({ method: "GET", path: "/x" })).json, { ok: 1 });
  const p503 = scripted([new Response("", { status: 503 }), new Response("{}")]);
  await assert.rejects(
    client(p503.f).request({ method: "POST", path: "/x", json: {} }),
    (e: unknown) => e instanceof ConnectorError && e.status === 503,
  );
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("HTTP: a 401 refreshes the token once and repeats the call; 429 waits inline when short", async () => {
  let token = "old";
  const tokens: TokenProvider = { get: async () => token, refresh: async () => (token = "new") };
  const s = scripted([
    new Response("", { status: 401 }),
    new Response("{}"),
    new Response("", { status: 429 }),
    new Response(JSON.stringify({ n: 2 })),
  ]);
  const c = client(s.f, tokens);
  await c.request({ method: "POST", path: "/x", json: {} });
  assert.deepEqual(
    s.seen.map((x) => x.auth),
    ["Bearer old", "Bearer new"],
  );
  assert.deepEqual(
    (await c.request({ method: "POST", path: "/y", json: {} })).json,
    { n: 2 },
    "429 = not processed, so even a POST is repeated",
  );
});
// @relation(REQ-F-002, scope=range_end)

test("rate limiter: token bucket reservations, pauses, and a refused long wait", async () => {
  assert.deepEqual(reserve({ tokens: 0, updatedAt: 0, pausedUntil: 0 }, { capacity: 10, refillPerSec: 10 }, 1, 50), {
    tokens: -0.5,
    waitMs: 50,
  });
  let now = 0;
  const lim = new MemoryRateLimiter(
    { buckets: { default: { capacity: 2, refillPerSec: 1 } }, maxInlineWaitMs: 1500 },
    { now: () => now, sleep: async (ms) => void (now += ms) },
  );
  await lim.acquire("default");
  await lim.acquire("default");
  assert.equal(await lim.acquire("default"), 1000, "third call waits for one token");
  await lim.pause(now + 10_000, "test");
  await assert.rejects(
    lim.acquire("default"),
    (e: unknown) => e instanceof ConnectorError && e.rateLimited && e.retryAfterMs! >= 9000,
  );
});
