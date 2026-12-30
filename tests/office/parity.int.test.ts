// @relation(US-421-AC3, REQ-F-080, scope=file)
// The UI-vs-OpenAPI parity diff (CI check). Inventory = the console's write calls
// (generated from apps/console/src), API side = the OpenAPI document the server serves (GET /v1/openapi.json,
// the same document as docs/api/openapi.json). Known gaps are listed in requirements/api-parity.json
// (shrink only; empty:
// the console routes without a /v1 resource have a /v1 operation that stands for them, v1/console.ts).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { harness, type Harness } from "../helpers/harness.ts";
import { consoleSources, parity, scanSources, type ParityConfig } from "../../apps/api/src/office/parity.ts";

const ROOT = join(import.meta.dirname, "../..");
const cfg = JSON.parse(readFileSync(join(ROOT, "requirements/api-parity.json"), "utf8")) as ParityConfig;
const apiSources = () => {
  const out: { path: string; text: string }[] = [];
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".ts") && !n.endsWith(".test.ts"))
        out.push({ path: relative(ROOT, p), text: readFileSync(p, "utf8") });
    }
  };
  walk(join(ROOT, "apps/api/src"));
  return out;
};

let h: Harness;
before(async () => {
  h = await harness({ worker: false });
});
after(() => h?.stop());

// @relation(US-421-AC3, REQ-F-080, scope=range_start)
test("parity: every console write is an OpenAPI operation with the same permission; the gap list is empty", async () => {
  const doc = (await h.call("GET", "/v1/openapi.json")).json;
  assert.ok(doc?.paths, "the served OpenAPI document");
  assert.deepEqual(
    doc,
    JSON.parse(readFileSync(join(ROOT, "docs/api/openapi.json"), "utf8")),
    "the served document is docs/api/openapi.json",
  );
  const r = parity(consoleSources(ROOT), apiSources(), doc, cfg);
  assert.ok(r.inventory.length >= 61, `inventory has ${r.inventory.length} write actions`);
  // no listed gaps any more; the list stays shrink-only
  assert.deepEqual(cfg.gaps, {}, "requirements/api-parity.json lists no gaps");
  assert.deepEqual(r.dynamic, [], "every console write call names its method literally (the inventory sees it)");
  assert.deepEqual(r.unclassified, [], "every console write call has a domain");
  assert.deepEqual(r.mismatches, [], "mapped pairs: the operation exists and has the same permission");
  assert.deepEqual(r.diff, [], "in-scope UI write actions without an OpenAPI operation");
  assert.deepEqual(
    r.staleGaps,
    [],
    "gaps that are covered now or no longer called: remove them from requirements/api-parity.json",
  );
  // the webhook page and the inline edit call /v1 directly: in parity by construction
  for (const k of ["POST /v1/webhooks/:p/deliveries/:p/redeliver", "PATCH /v1/leads/:p"])
    assert.ok(
      r.inventory.some((x) => x.key === k),
      k,
    );
  // every operation that stands for a console route: the route exists, and so does the operation
  const routes = new Set(h.app.routes.map((x) => `${x.method} ${x.path.replace(/\/:[A-Za-z_]+/g, "/:p")}`));
  for (const [p, item] of Object.entries<any>(doc.paths)) {
    for (const [m, o] of Object.entries<any>(item)) {
      if (!o["x-console-route"]) continue;
      const [cm, cp] = (o["x-console-route"] as string).split(" ");
      assert.ok(
        routes.has(`${cm} ${cp!.replace(/\/:[A-Za-z_]+/g, "/:p")}`),
        `${o.operationId}: console route ${o["x-console-route"]} exists`,
      );
      assert.ok(routes.has(`${m.toUpperCase()} ${p.replace(/\{\w+\}/g, ":p")}`), `${o.operationId} is served`);
      assert.ok(
        o["x-required-scope"] || o.security?.length === 0 || o.security?.length === 1,
        `${o.operationId} names its permission or its authentication`,
      );
    }
  }
});
// @relation(US-421-AC3, REQ-F-080, scope=range_end)

// @relation(US-421-AC3, scope=range_start)
test("the dev sign-in the console calls exists only on a development server (devOnly)", async () => {
  assert.deepEqual(Object.keys(cfg.devOnly ?? {}), ["POST /api/dev/login"]);
  const prod = await harness({ worker: false, app: { devAuth: undefined } });
  try {
    assert.equal(
      prod.app.routes.some((x) => x.path === "/api/dev/login"),
      false,
      "no dev login without the dev auth provider",
    );
  } finally {
    await prod.stop();
  }
});
// @relation(US-421-AC3, scope=range_end)

// @relation(US-421, REQ-F-080, scope=range_start)
test("the parity check fails on a new unmapped write, a wrong permission and a stale gap (no false pass)", () => {
  const files = [
    {
      path: "x.tsx",
      text: 'api("POST", `/api/events/${id}/clone`); api("PATCH", `/api/events/${id}`); api("PUT", "/api/brand-new"); v1("POST", `/v1/webhooks/${a}/nope`); api(method, "/api/x"); v1("PATCH", `/v1/events/${id}`); api(on ? "PUT" : "DELETE", `/api/events/${id}`);',
    },
  ];
  const doc = {
    paths: {
      "/v1/events": { post: { operationId: "createEvent", "x-required-scope": "event.read" } },
      "/v1/events/{eventId}": { patch: { operationId: "updateEvent", "x-required-scope": "event.read" } },
    },
  };
  const r = parity(
    files,
    [{ path: "a.ts", text: 'app.post("/api/events", async (c) => { const p = need(c, "event.create");' }],
    doc,
    {
      ...cfg,
      devOnly: {},
      v1Permissions: { "PATCH /v1/events/:p": "event.update" },
      mapped: { "POST /api/events": "createEvent" },
      gaps: { "POST /api/events/:p/clone": { owner: "x", note: "" }, "PATCH /api/gone": { owner: "x", note: "" } },
    },
  );
  // a /v1 call whose operation has a weaker permission than the console action is in the diff
  assert.deepEqual(
    r.diff.sort(),
    [
      "DELETE /api/events/:p",
      "PATCH /api/events/:p",
      "PATCH /v1/events/:p (permission: console event.update vs updateEvent event.read)",
      "POST /v1/webhooks/:p/nope",
      "PUT /api/events/:p",
    ].sort(),
  );
  assert.deepEqual(r.unclassified, ["PUT /api/brand-new"]);
  assert.deepEqual(r.staleGaps, ["PATCH /api/gone"]);
  assert.equal(r.dynamic.length, 1);
  const m = parity(
    [{ path: "y.tsx", text: 'api("POST", "/api/events")' }],
    [{ path: "a.ts", text: 'app.post("/api/events", async (c) => { const p = need(c, "event.create");' }],
    doc,
    { ...cfg, devOnly: {}, mapped: { "POST /api/events": "createEvent" }, gaps: {} },
  );
  assert.deepEqual(m.mismatches, ["POST /api/events: permission event.create vs createEvent event.read"]);
  // an operation that stands for a console route (x-console-route) covers it; a stale gap for it is reported
  const bridged = {
    paths: {
      "/v1/events/{eventId}/clone": {
        post: {
          operationId: "cloneEvent",
          "x-required-scope": "event.create",
          "x-console-route": "POST /api/events/:id/clone",
        },
      },
    },
  };
  const b = parity(
    [{ path: "w.tsx", text: 'api("POST", `/api/events/${id}/clone`); api("POST", "/api/dev/login")' }],
    [],
    bridged,
    {
      ...cfg,
      devOnly: { "POST /api/dev/login": "dev" },
      mapped: {},
      gaps: { "POST /api/events/:p/clone": { owner: "x", note: "" } },
    },
  );
  assert.deepEqual(b.diff, []);
  assert.deepEqual(b.staleGaps, ["POST /api/events/:p/clone"]);
  assert.equal(
    scanSources([{ path: "z.tsx", text: 'api<{ q: number }>("DELETE", `/api/a/${b}?c=1`)' }]).writes[0]!.path,
    "/api/a/:p",
  );
});
// @relation(US-421, REQ-F-080, scope=range_end)
