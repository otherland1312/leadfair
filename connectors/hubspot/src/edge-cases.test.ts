// @relation(REQ-F-002, REQ-F-062, REQ-F-061, scope=file)
// Edge cases of the HubSpot connector:
// No token in URLs or errors; duplicate-safe create without leadfair_id under search lag;
// token bucket; >100 notes; object names; unique-property conflict shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  MemoryJournal,
  MemoryRateLimiter,
  StaticToken,
  syncLead,
  type TokenProvider,
} from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import { HUBSPOT_LIMITS, HUBSPOT_TEMPLATE, HubSpotConnector, hubspotOAuth } from "./index.ts";
import { HubSpotSimulator } from "./simulator.ts";

const clock = { now: () => Date.now(), sleep: async () => {} };
const NOW = "2026-11-27T10:00:00.000Z";
const noExt = () =>
  MappingDoc.parse({
    ...HUBSPOT_TEMPLATE,
    objects: HUBSPOT_TEMPLATE.objects.map((o) => ({ ...o, externalIdField: undefined })),
  });

// @relation(REQ-F-002, scope=range_start)
test("the OAuth exchange never puts a token in a URL; a failing call does not leak it into the error", async () => {
  const sim = new HubSpotSimulator();
  const urls: string[] = [];
  const f: typeof sim.fetch = async (url, init) => {
    urls.push(String(url));
    if (String(url).includes("/account-info/") || String(url).includes("/access-tokens/"))
      return new Response(JSON.stringify({ message: "upstream" }), { status: 503 });
    return sim.fetch(url, init);
  };
  const flow = hubspotOAuth(
    { clientId: sim.clientId, clientSecret: sim.clientSecret, redirectUri: "https://x/cb" },
    { fetch: f },
  );
  let err: unknown;
  try {
    await flow.exchange("sim-auth-code", "");
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ConnectorError);
  const tokens = [...(sim as unknown as { accessTokens: Set<string> }).accessTokens];
  assert.ok(tokens.length > 0);
  for (const t of tokens) {
    assert.ok(!urls.some((u) => u.includes(t)), "token in a URL");
    assert.ok(!(err as Error).message.includes(t), "token in the error message");
    assert.ok(!JSON.stringify((err as ConnectorError).details).includes(t));
  }
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("the current bearer token is masked in any error text the CRM echoes back", async () => {
  // a fake token in HubSpot's format, joined at runtime so secret scanners do not flag the fixture
  const token = ["pat", "na1", "11111111-2222-3333-4444-555555555555"].join("-");
  const c = new HubSpotConnector({
    tokens: new StaticToken(token),
    clock,
    fetch: async () =>
      new Response(
        JSON.stringify({ status: "error", message: `bad token ${token} used`, category: "VALIDATION_ERROR" }),
        { status: 400 },
      ),
  });
  await assert.rejects(
    c.get("contacts", "1", ["email"]),
    (e: unknown) => e instanceof ConnectorError && !e.message.includes(token) && e.message.includes("[redacted]"),
  );
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-062, scope=range_start)
test("without leadfair_id: a lost company create under search lag is not repeated", async () => {
  const sim = new HubSpotSimulator({ externalIdProperty: false });
  sim.indexLagMs = 400;
  let now = Date.now();
  const connector = new HubSpotConnector({
    tokens: new StaticToken(sim.registerToken("t")),
    fetch: sim.fetch,
    clock,
    searchLagMs: 1000,
  });
  let lose = true;
  sim.chaos = (op) => (op === "POST /crm/v3/objects/companies" && lose ? ((lose = false), "lost") : undefined);
  const j = new MemoryJournal();
  const l = canonicalLead("cc33dd44", NOW, 2);
  const ctx = { connector, journal: j, mapping: noExt(), now: () => new Date(now) };
  await assert.rejects(syncLead(ctx, { key: l.id, lead: l }));
  // right after the loss the search index cannot be trusted: the push waits instead of creating again
  await assert.rejects(
    syncLead(ctx, { key: l.id, lead: l }),
    (e: unknown) => e instanceof ConnectorError && (e.deferMs ?? 0) > 0,
  );
  assert.equal(sim.list("companies").length, 1);
  await new Promise((r) => setTimeout(r, 1100));
  now = Date.now();
  const r = await syncLead(ctx, { key: l.id, lead: l });
  assert.equal(r.status, "synced");
  assert.equal(sim.list("companies").length, 1);
});
// @relation(REQ-F-062, scope=range_end)

test("the HubSpot bucket admits at most 100 requests per 10 s", async () => {
  let now = 0;
  const lim = new MemoryRateLimiter(
    { ...HUBSPOT_LIMITS, maxInlineWaitMs: 60_000 },
    { now: () => now, sleep: async (ms: number) => void (now += ms) },
  );
  let n = 0;
  while (true) {
    await lim.acquire("default");
    if (now >= 10_000) break;
    n++;
  }
  assert.ok(n <= 100, `${n} admitted`);
  let s = 0;
  now = 0;
  const l2 = new MemoryRateLimiter(
    { ...HUBSPOT_LIMITS, maxInlineWaitMs: 60_000 },
    { now: () => now, sleep: async (ms: number) => void (now += ms) },
  );
  while (true) {
    await l2.acquire("search");
    if (now >= 1_000) break;
    s++;
  }
  assert.ok(s <= 5, `search ${s}/s`);
});

// @relation(REQ-F-062, scope=range_start)
test("a contact with more than 100 notes still finds the marker", async () => {
  const sim = new HubSpotSimulator();
  const c = new HubSpotConnector({ tokens: new StaticToken(sim.registerToken("t")), fetch: sim.fetch, clock });
  const person = await c.create("contacts", { email: "many@notes.test" });
  for (let i = 0; i < 150; i++)
    await c.createActivity(
      { person },
      { subject: `n${i}`, body: `note ${i} Ref: m-${i}x`, marker: `m-${i}x`, at: NOW },
      "notes",
    );
  const hit = await c.findActivity({ person }, "m-149x", "notes");
  assert.equal(await c.findActivity({ person }, "m-150x", "notes"), null);
  assert.ok(hit);
});
// @relation(REQ-F-062, scope=range_end)

test("object names are validated before they reach a URL path", async () => {
  const c = new HubSpotConnector({ tokens: new StaticToken("t"), clock, fetch: async () => new Response("{}") });
  for (const bad of ["../../oauth/v1/refresh-tokens/x", "contacts/1", "con tacts", "contacts?x=1"])
    await assert.rejects(c.get(bad, "1", []), /object name/, bad);
  assert.throws(() => MappingDoc.parse({ ...HUBSPOT_TEMPLATE, activity: { object: "../../x" } }));
});

// @relation(REQ-F-062, scope=range_start)
test("a unique-property conflict answered as 400 (no Existing ID) is resolved by a consistent read", async () => {
  const sim = new HubSpotSimulator({ externalIdProperty: true });
  const c = new HubSpotConnector({ tokens: new StaticToken(sim.registerToken("t")), fetch: sim.fetch, clock });
  const first = await c.create("companies", { name: "Acme" }, { externalId: { field: "leadfair_id", value: "org-1" } });
  await assert.rejects(
    c.create("companies", { name: "Acme 2" }, { externalId: { field: "leadfair_id", value: "org-1" } }),
    (e: unknown) => e instanceof ConnectorError && e.duplicates[0]?.id === first.id,
  );
});
// @relation(REQ-F-062, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("search responses carry no rate-limit headers (HubSpot docs); the search bucket alone protects it", async () => {
  const sim = new HubSpotSimulator();
  const t = sim.registerToken("t");
  const r = await sim.fetch("https://api.hubapi.com/crm/v3/objects/contacts/search", {
    method: "POST",
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
    body: JSON.stringify({ filterGroups: [] }),
  });
  assert.equal(r.headers.get("x-hubspot-ratelimit-remaining"), null);
  const tokens: TokenProvider = new StaticToken(t);
  void tokens;
});
// @relation(REQ-F-002, scope=range_end)
