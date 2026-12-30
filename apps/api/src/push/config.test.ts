// @relation(US-249-AC2, scope=file)
// The push provider configuration: mock by default in dev/CI, refused in production; FCM for Android and
// APNs for iOS behind PUSH_PROVIDER=fcm-apns; a platform without configuration fails visibly.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { PlatformRouter, devMockPush, pushProviderFromEnv } from "./config.ts";
import { MockPushProvider } from "./mock.ts";
import type { PushMessage } from "./provider.ts";

const m = (platform: "android" | "ios"): PushMessage => ({
  token: "t-1",
  platform,
  collapseKey: "help:1",
  title: "a",
  body: "b",
  data: { kind: "help" },
  ttlSeconds: 60,
});

// @relation(US-249-AC2, scope=range_start)
test("provider from env: mock in dev/CI (shared instance), off in production, mock refused in production", async () => {
  assert.equal(pushProviderFromEnv({}), devMockPush);
  assert.equal(pushProviderFromEnv({ PUSH_PROVIDER: "mock" }).name, "mock");
  const off = pushProviderFromEnv({ NODE_ENV: "production" });
  assert.equal(off.name, "off");
  assert.deepEqual(await off.send(m("android")), { status: "failed", error: "push_not_configured" });
  assert.throws(() => pushProviderFromEnv({ NODE_ENV: "production", PUSH_PROVIDER: "mock" }), /refused in production/);
  assert.throws(() => pushProviderFromEnv({ PUSH_PROVIDER: "carrier-pigeon" }), /PUSH_PROVIDER/);
  assert.throws(() => pushProviderFromEnv({ PUSH_PROVIDER: "fcm-apns" }), /needs/);
});
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC2, scope=range_start)
test("fcm-apns reads the key files; the router sends Android to FCM and iOS to APNs", () => {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const ec = generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const files: Record<string, string> = {
    "/sa.json": JSON.stringify({ client_email: "x@y", private_key: rsa }),
    "/k.p8": ec,
  };
  const p = pushProviderFromEnv(
    {
      NODE_ENV: "production",
      PUSH_PROVIDER: "fcm-apns",
      FCM_PROJECT_ID: "p",
      FCM_SERVICE_ACCOUNT_FILE: "/sa.json",
      APNS_KEY_FILE: "/k.p8",
      APNS_KEY_ID: "K",
      APNS_TEAM_ID: "T",
      APNS_ENV: "sandbox",
    },
    (f) => files[f]!,
  ) as PlatformRouter;
  assert.equal(p.name, "router");
  assert.equal(p.fcm?.name, "fcm");
  assert.equal(p.apns?.name, "apns");
  const only = pushProviderFromEnv(
    { PUSH_PROVIDER: "fcm-apns", FCM_PROJECT_ID: "p", FCM_SERVICE_ACCOUNT_FILE: "/sa.json" },
    (f) => files[f]!,
  ) as PlatformRouter;
  assert.equal(only.apns, null);
  assert.throws(
    () =>
      pushProviderFromEnv(
        { PUSH_PROVIDER: "fcm-apns", FCM_PROJECT_ID: "p", FCM_SERVICE_ACCOUNT_FILE: "/bad.json" },
        () => "{}",
      ),
    /client_email/,
  );
});
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC2, scope=range_start)
test("router: by platform; a platform without a provider fails with push_platform_not_configured", async () => {
  const a = new MockPushProvider();
  const i = new MockPushProvider();
  const r = new PlatformRouter({ fcm: a, apns: i });
  await r.send(m("android"));
  await r.send(m("ios"));
  assert.deepEqual([a.sent.length, i.sent.length], [1, 1]);
  assert.deepEqual(await new PlatformRouter({ fcm: a }).send(m("ios")), {
    status: "failed",
    error: "push_platform_not_configured",
  });
});
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
test("mock provider: records, scripted results, invalid tokens, thrown errors", async () => {
  const p = new MockPushProvider();
  p.invalidTokens.add("dead");
  p.script.push({ status: "retry", error: "x" }, new TypeError("boom"));
  assert.deepEqual(await p.send(m("android")), { status: "retry", error: "x" });
  await assert.rejects(p.send(m("android")), TypeError);
  assert.deepEqual(await p.send({ ...m("android"), token: "dead" }), {
    status: "invalid_token",
    error: "UNREGISTERED",
  });
  assert.deepEqual(await p.send(m("ios")), { status: "sent", id: "mock-1" });
  assert.equal(p.sent.length, 4);
  p.clear();
  assert.equal(p.sent.length, 0);
});
// @relation(US-249-AC4, scope=range_end)
