import assert from "node:assert/strict";
import { test } from "node:test";
import { ConnectorError, HttpClient, StaticToken, createdId, tokenAnswer } from "./index.ts";

function client(base = "https://api.crm.example") {
  const seen: string[] = [];
  const http = new HttpClient({
    name: "t",
    base,
    tokens: new StaticToken("secret-token"),
    fetch: async (url) => {
      seen.push(url);
      return new Response('{"ok":true}', { status: 200 });
    },
    classify: (_req, status) => new ConnectorError(`status ${status}`, false, status),
  });
  return { http, seen };
}

test("relative paths resolve against the base", async () => {
  const { http, seen } = client();
  const r = await http.request({ method: "GET", path: "/v1/items", query: { q: "a" } });
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(seen, ["https://api.crm.example/v1/items?q=a"]);
});

test("an absolute URL on the base origin is allowed (pagination links)", async () => {
  const { http, seen } = client();
  await http.request({ method: "GET", path: "https://api.crm.example/v1/items?after=2" });
  assert.deepEqual(seen, ["https://api.crm.example/v1/items?after=2"]);
});

test("the bearer token is never sent to another origin", async () => {
  const { http, seen } = client();
  for (const path of [
    "https://evil.example/steal",
    "http://api.crm.example/v1",
    "@evil.example/x",
    ".evil.example/x",
  ]) {
    await assert.rejects(
      http.request({ method: "GET", path }),
      (e: ConnectorError) => e.code === "BAD_HOST" && !e.retryable,
      path,
    );
  }
  assert.deepEqual(seen, []);
});

test("JSON bodies are typed unknown and parse failures give null", async () => {
  const http = new HttpClient({
    name: "t",
    base: "https://api.crm.example",
    fetch: async () => new Response("not json"),
    classify: () => new ConnectorError("x", false),
  });
  const r = await http.request({ method: "GET", path: "/x" });
  assert.equal(r.json, null);
  assert.equal(r.text, "not json");
});

test("a created record without an id is an ambiguous write", () => {
  assert.equal(createdId({ id: 42 }, "create"), "42");
  for (const j of [null, {}, { id: "" }]) {
    assert.throws(
      () => createdId(j, "crm create contacts"),
      (e: ConnectorError) => e.ambiguous === true && e.retryable && e.code === "NO_ID",
    );
  }
});

test("a token answer without an access token is an OAuth error", () => {
  assert.equal(tokenAnswer({ access_token: "a", refresh_token: "r" }, "oauth").refresh_token, "r");
  for (const j of [null, {}, { access_token: "" }, { access_token: 1 }]) {
    assert.throws(
      () => tokenAnswer(j, "crm oauth"),
      (e: ConnectorError) => e.code === "OAUTH" && !e.retryable,
    );
  }
});
