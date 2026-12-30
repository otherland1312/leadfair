// @relation(US-249, scope=file)
// The FCM HTTP v1 provider against recorded API fixtures (fixtures/fcm/*.json): request shape
// (OAuth2 JWT-bearer grant, messages:send body, collapse key / tag, TTL, data keys only) and the result mapping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FcmProvider, FCM_SCOPE } from "./fcm.ts";
import type { PushMessage } from "./provider.ts";

const dir = join(import.meta.dirname, "fixtures", "fcm");
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const msg: PushMessage = {
  token: "fcm-token-placeholder-0001",
  platform: "android",
  collapseKey: "handover:lead-1.1764600000000",
  title: "Müller GmbH: Lisa handed you the conversation",
  body: "Open the conversation",
  data: { kind: "handover", leadId: "lead-1", signalId: "sig-1", sourceId: "lead-1.1764600000000" },
  ttlSeconds: 300,
};

/** deep subset: every key of `want` is in `got` with an equal (subset) value */
function subset(got: unknown, want: unknown, path = "$"): void {
  if (want && typeof want === "object" && !Array.isArray(want)) {
    assert.ok(got && typeof got === "object", `${path} is an object`);
    for (const [k, v] of Object.entries(want)) subset((got as Record<string, unknown>)[k], v, `${path}.${k}`);
  } else assert.deepEqual(got, want, path);
}

function harness(responses: { status: number; headers: Record<string, string>; body: unknown }[]) {
  const sends: { url: string; init: RequestInit }[] = [];
  const grants: URLSearchParams[] = [];
  let tokenNo = 0;
  const queue = [...responses];
  const f = (async (url: string | URL, init: RequestInit = {}) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      grants.push(new URLSearchParams(String(init.body)));
      return new Response(
        JSON.stringify({ access_token: `ya29.test-${++tokenNo}`, expires_in: 3599, token_type: "Bearer" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    sends.push({ url: u, init });
    const r = queue.shift();
    if (!r) throw new Error("no more recorded responses");
    return new Response(JSON.stringify(r.body), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  const p = new FcmProvider({
    projectId: "leadfair-test",
    serviceAccount: { client_email: "push@leadfair-test.iam.gserviceaccount.com", private_key: pem },
    fetch: f,
    now: () => 1_764_600_000_000,
  });
  return { p, sends, grants };
}

/** One recorded fixture: the request the provider sends and the result it reads from the answer. */
const fixtureTest = (fx: (typeof fixtures)[number]) => async () => {
  const { p, sends, grants } = harness(fx.responses);
  const res = await p.send(msg);
  assert.deepEqual(res, fx.expect);
  assert.equal(sends.length, fx.responses.length);
  assert.equal(grants.length, fx.tokenRequests);
  for (const [i, s] of sends.entries()) {
    assert.equal(new URL(s.url).pathname, fx.request.path);
    assert.equal(s.init.method, fx.request.method);
    const h = s.init.headers as Record<string, string>;
    subset(h, fx.request.headers);
    assert.equal(h.authorization, `Bearer ya29.test-${i + 1}`, "a 401 drops the cached access token");
    const body = JSON.parse(String(s.init.body));
    subset(body, fx.request.body);
    // a data-only message: the pointer keys plus what expo-notifications builds the notification from
    assert.deepEqual(
      body.message.data,
      { ...msg.data, title: msg.title, message: msg.body, tag: msg.collapseKey, channelId: "signals" },
      "only the given data keys",
    );
    assert.equal(body.message.notification, undefined, "no FCM notification block (no click_action to match)");
    assert.equal(body.message.android.notification, undefined);
    assert.equal(body.apns, undefined);
  }
  const text = JSON.stringify(res);
  assert.ok(!text.includes(msg.token), "no token in the result");
};

// @relation(US-249-AC2, scope=range_start)
for (const fx of fixtures.filter((f) => f.expect.status === "sent"))
  test(`FCM v1 fixture ${fx.name}: request shape and result sent`, fixtureTest(fx));
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
for (const fx of fixtures.filter((f) => f.expect.status !== "sent"))
  test(`FCM v1 fixture ${fx.name}: request shape and error result ${fx.expect.status}`, fixtureTest(fx));
// @relation(US-249-AC4, scope=range_end)

// @relation(US-249-AC2, scope=range_start)
test("FCM v1 auth: JWT-bearer grant signed RS256 by the service account, scope firebase.messaging; token cached", async () => {
  const ok = { status: 200, headers: {}, body: { name: "projects/leadfair-test/messages/1" } };
  const { p, grants } = harness([ok, ok]);
  await p.send(msg);
  await p.send(msg);
  assert.equal(grants.length, 1, "the access token is reused until 60 s before it expires");
  const g = grants[0]!;
  assert.equal(g.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  const [h, c, s] = g.get("assertion")!.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
  assert.deepEqual(claims, {
    iss: "push@leadfair-test.iam.gserviceaccount.com",
    scope: FCM_SCOPE,
    aud: "https://oauth2.googleapis.com/token",
    iat: 1_764_600_000,
    exp: 1_764_603_600,
  });
  assert.ok(createVerify("RSA-SHA256").update(`${h}.${c}`).verify(publicKey, Buffer.from(s!, "base64url")));
});
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
test("FCM v1: a network error is a retry; a failing token endpoint retries (5xx) or fails (4xx)", async () => {
  const net = new FcmProvider({
    projectId: "x",
    serviceAccount: { client_email: "a@b", private_key: pem },
    fetch: (async (u: string) =>
      String(u).includes("oauth2")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }))
        : Promise.reject(new TypeError("fetch failed"))) as typeof fetch,
  });
  assert.deepEqual(await net.send(msg), { status: "retry", error: "network" });
  const auth5 = new FcmProvider({
    projectId: "x",
    serviceAccount: { client_email: "a@b", private_key: pem },
    fetch: (async () => new Response("{}", { status: 503 })) as typeof fetch,
  });
  assert.deepEqual(await auth5.send(msg), { status: "retry", error: "fcm_auth_http_503" });
  const auth4 = new FcmProvider({
    projectId: "x",
    serviceAccount: { client_email: "a@b", private_key: pem },
    fetch: (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as typeof fetch,
  });
  assert.deepEqual(await auth4.send(msg), { status: "failed", error: "fcm_auth_http_400" });
});
// @relation(US-249-AC4, scope=range_end)

// @relation(US-249-AC6, scope=range_start)
test("FCM v1: the category and the per-kind channel travel as data for the phone-built notification; a pointer key cannot shadow them", async () => {
  const { p, sends } = harness([{ status: 200, headers: {}, body: { name: "n" } }]);
  await p.send({ ...msg, category: "help", channelId: "help", data: { ...msg.data, title: "spoof", categoryId: "x" } });
  const d = JSON.parse(String(sends[0]!.init.body)).message.data;
  assert.deepEqual(
    [d.categoryId, d.channelId, d.title, d.message, d.tag],
    ["help", "help", msg.title, msg.body, msg.collapseKey],
  );
  assert.equal(JSON.parse(String(sends[0]!.init.body)).message.android.priority, "HIGH");
});
// @relation(US-249-AC6, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
test("FCM v1: a send without an answer within the timeout is a retry", async () => {
  const hang = new FcmProvider({
    projectId: "x",
    serviceAccount: { client_email: "a@b", private_key: pem },
    timeoutMs: 50,
    fetch: (async (u: string, init: RequestInit = {}) =>
      String(u).includes("oauth2")
        ? new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }))
        : new Promise((_r, rej) =>
            init.signal?.addEventListener("abort", () => rej(new DOMException("timeout", "TimeoutError"))),
          )) as typeof fetch,
  });
  assert.deepEqual(await hang.send(msg), { status: "retry", error: "network" });
});
// @relation(US-249-AC4, scope=range_end)
