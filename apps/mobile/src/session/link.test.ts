// "Send me a new link" says "sent" only when the server took the request; an unreachable server (no network,
// no answer, a proxy page instead of the API) says "No connection to the server — try again".
import { test } from "node:test";
import assert from "node:assert/strict";
import { sessionApi } from "./client.ts";
import { requestSignInLink } from "./link.ts";

type R = { ok: boolean; status: number; headers: { get(n: string): string | null }; text(): Promise<string> };
const reply = (status: number, body: string): R => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: () => null },
  text: async () => body,
});

// @relation(US-122, scope=range_start)
test("a sign-in link request against an unreachable server is not reported as sent", async () => {
  const down = sessionApi("http://10.0.2.2:1", null, {
    fetch: async () => Promise.reject(new TypeError("Network request failed")),
  });
  assert.equal(await requestSignInLink(down, "a@b.de", "de"), "noConnection");
  const silent = sessionApi("http://10.0.2.2:1", null, {
    timeoutMs: 20,
    fetch: (_u, i) => new Promise((_r, rej) => i.signal?.addEventListener("abort", () => rej(new Error("aborted")))),
  });
  assert.equal(await requestSignInLink(silent, "a@b.de", "de"), "noConnection");
  const proxy = sessionApi("http://x", null, { fetch: async () => reply(200, "<html>Bad gateway</html>") });
  assert.equal(
    await requestSignInLink(proxy, "a@b.de", "en"),
    "noConnection",
    "a 200 that is not the API's answer is no proof",
  );
  const gateway = sessionApi("http://x", null, { fetch: async () => reply(502, "") });
  assert.equal(await requestSignInLink(gateway, "a@b.de", "en"), "noConnection");
});
// @relation(US-122, scope=range_end)

// @relation(US-122, scope=range_start)
test("the API's 202 {sent:true} is 'sent'; a throttle says wait", async () => {
  let body: unknown = null;
  const ok = sessionApi("http://x", null, {
    fetch: async (_u, i) => (
      (body = JSON.parse(i.body!)),
      reply(202, JSON.stringify({ sent: true, validMinutes: 15 }))
    ),
  });
  assert.equal(await requestSignInLink(ok, " a@b.de ", "de"), "sent");
  assert.deepEqual(body, { email: "a@b.de", language: "de", purpose: "app" });
  const busy = sessionApi("http://x", null, {
    fetch: async () => reply(429, JSON.stringify({ error: "rate_limited" })),
  });
  assert.equal(await requestSignInLink(busy, "a@b.de", "de"), "busy");
});
// @relation(US-122, scope=range_end)
