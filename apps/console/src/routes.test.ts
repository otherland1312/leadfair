// Console routes: every known path resolves to its page, the start path to the start redirect, anything else to
// the "not found" page (a mistyped URL must not look like a page that never finishes loading).
import { test } from "node:test";
import assert from "node:assert/strict";
import { ROUTES, availableIn, match, resolveRoute } from "./routes.ts";

test("known paths resolve to their page, with params", () => {
  assert.deepEqual(resolveRoute("/leads"), { kind: "page", route: "/leads", params: {} });
  assert.deepEqual(resolveRoute("/leads/abc%20d"), { kind: "page", route: "/leads/:id", params: { id: "abc d" } });
  assert.deepEqual(resolveRoute("/team"), { kind: "page", route: "/team", params: {} });
  assert.deepEqual(resolveRoute("/teams"), { kind: "page", route: "/teams", params: {} });
  for (const r of ROUTES) assert.equal(resolveRoute(r.replace(":id", "x")).kind, "page", r);
});

test("the start path redirects; unknown paths are not found", () => {
  assert.equal(resolveRoute("/").kind, "start");
  assert.equal(resolveRoute("").kind, "start");
  assert.equal(resolveRoute("/lead").kind, "notFound");
  assert.equal(resolveRoute("/leads/a/b").kind, "notFound");
  assert.equal(resolveRoute("/setupx").kind, "notFound");
});

test("match compares segment by segment", () => {
  assert.deepEqual(match("/leads/:id", "/leads/7"), { id: "7" });
  assert.equal(match("/leads/:id", "/leads"), null);
  assert.equal(match("/leads", "/review"), null);
});

test("the self-hosted edition has no billing page; the hosted edition has", () => {
  assert.equal(resolveRoute("/billing", "selfhosted").kind, "notFound");
  assert.deepEqual(resolveRoute("/billing", "hosted"), { kind: "page", route: "/billing", params: {} });
  assert.equal(availableIn("/billing", "selfhosted"), false);
  assert.equal(availableIn("/leads", "selfhosted"), true);
  for (const r of ROUTES)
    if (r !== "/billing") assert.equal(resolveRoute(r.replace(":id", "x"), "selfhosted").kind, "page", r);
});
