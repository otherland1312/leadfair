// @relation(US-249, scope=file)
// The APNs provider against recorded API fixtures (fixtures/apns/*.json): request shape (ES256
// provider JWT, apns-* headers, collapse id, expiration, payload with only the given data keys) and the result mapping.
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ApnsProvider, utf8Truncate, type ApnsRequest, type ApnsResponse } from "./apns.ts";
import type { PushMessage } from "./provider.ts";

const dir = join(import.meta.dirname, "fixtures", "apns");
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const NOW = 1_764_600_000_000;

const msg: PushMessage = {
  token: "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
  platform: "ios",
  collapseKey: "help:2f1c0b9e-0000-4000-8000-000000000001",
  title: "Müller GmbH: Lisa needs help at the booth",
  body: "Hydraulics",
  data: { kind: "help", leadId: "lead-1", signalId: "sig-1", sourceId: "2f1c0b9e-0000-4000-8000-000000000001" },
  category: "help",
  ttlSeconds: 900,
};

function subset(got: unknown, want: unknown, path = "$"): void {
  if (want && typeof want === "object" && !Array.isArray(want)) {
    assert.ok(got && typeof got === "object", `${path} is an object`);
    for (const [k, v] of Object.entries(want)) subset((got as Record<string, unknown>)[k], v, `${path}.${k}`);
  } else assert.deepEqual(got, want, path);
}

function harness(responses: ApnsResponse[], now = () => NOW) {
  const reqs: ApnsRequest[] = [];
  const queue = [...responses];
  const p = new ApnsProvider({
    keyId: "ABC123DEFG",
    teamId: "TEAM123456",
    privateKey: pem,
    now,
    transport: async (r) => {
      reqs.push(r);
      const x = queue.shift();
      if (!x) throw new Error("no more recorded responses");
      return x;
    },
  });
  return { p, reqs };
}

function jwtOf(r: ApnsRequest) {
  const [h, c, s] = r.headers.authorization!.replace(/^bearer /, "").split(".");
  return {
    head: JSON.parse(Buffer.from(h!, "base64url").toString()),
    claims: JSON.parse(Buffer.from(c!, "base64url").toString()),
    ok: verify(
      "sha256",
      Buffer.from(`${h}.${c}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(s!, "base64url"),
    ),
    sigBytes: Buffer.from(s!, "base64url").length,
    raw: r.headers.authorization,
  };
}

/** One recorded fixture: the request the provider sends and the result it reads from the answer. */
const fixtureTest = (fx: (typeof fixtures)[number]) => async () => {
  const t = NOW;
  const { p, reqs } = harness(fx.responses, () => t);
  const res = await p.send(msg);
  assert.deepEqual(res, fx.expect);
  assert.equal(reqs.length, fx.responses.length);
  for (const r of reqs) {
    assert.equal(r.method, fx.request.method);
    assert.equal(r.path, fx.request.path);
    subset(r.headers, fx.request.headers);
    assert.equal(r.headers["apns-expiration"], String(NOW / 1000 + 900));
    const body = JSON.parse(r.body);
    subset(body, fx.request.body);
    assert.equal(body.aps["thread-id"], "lead-1");
    const { aps: _a, ...data } = body;
    assert.deepEqual(data, msg.data, "only the given data keys next to aps");
    const j = jwtOf(r);
    assert.deepEqual(j.head, { alg: "ES256", kid: "ABC123DEFG" });
    assert.deepEqual(j.claims, { iss: "TEAM123456", iat: NOW / 1000 });
    assert.equal(j.sigBytes, 64, "JOSE r||s signature");
    assert.ok(j.ok, "the provider JWT verifies with the key's public part");
  }
  if (reqs.length === 2)
    assert.notEqual(
      reqs[0]!.headers.authorization,
      reqs[1]!.headers.authorization,
      "ExpiredProviderToken makes a fresh JWT",
    );
  assert.ok(!JSON.stringify(res).includes(msg.token));
};

// @relation(US-249-AC2, scope=range_start)
for (const fx of fixtures.filter((f) => f.expect.status === "sent"))
  test(`APNs fixture ${fx.name}: request shape and result sent`, fixtureTest(fx));
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
for (const fx of fixtures.filter((f) => f.expect.status !== "sent"))
  test(`APNs fixture ${fx.name}: request shape and error result ${fx.expect.status}`, fixtureTest(fx));
// @relation(US-249-AC4, scope=range_end)

// @relation(US-249-AC2, scope=range_start)
test("APNs provider JWT is reused for 50 minutes, then renewed", async () => {
  let t = NOW;
  const ok: ApnsResponse = { status: 200, headers: {}, body: "" };
  const { p, reqs } = harness([ok, ok, ok], () => t);
  await p.send(msg);
  t += 49 * 60_000;
  await p.send(msg);
  t += 2 * 60_000;
  await p.send(msg);
  assert.equal(reqs[0]!.headers.authorization, reqs[1]!.headers.authorization);
  assert.notEqual(reqs[1]!.headers.authorization, reqs[2]!.headers.authorization);
});
// @relation(US-249-AC2, scope=range_end)

// @relation(US-249-AC4, scope=range_start)
test("APNs: a transport error is a retry; the collapse id is cut to 64 bytes", async () => {
  const p = new ApnsProvider({
    keyId: "K",
    teamId: "T",
    privateKey: pem,
    transport: async () => Promise.reject(new Error("ECONNRESET")),
  });
  assert.deepEqual(await p.send(msg), { status: "retry", error: "network" });
  const { p: q, reqs } = harness([{ status: 200, headers: {}, body: "" }]);
  await q.send({ ...msg, collapseKey: `mention:${"ä".repeat(60)}` });
  assert.ok(Buffer.byteLength(reqs[0]!.headers["apns-collapse-id"]!) <= 64);
  assert.equal(utf8Truncate("abc", 64), "abc");
});
// @relation(US-249-AC4, scope=range_end)
