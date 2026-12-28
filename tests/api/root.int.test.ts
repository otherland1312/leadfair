// The site root sends a browser to the console (the only web UI the server ships).
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";

let h: Harness;
before(async () => {
  h = await harness({ app: { serveWeb: true } });
});
after(() => h?.stop());

test("GET / redirects to the console", async () => {
  const res = await h.app.request("/");
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/console/");
});
