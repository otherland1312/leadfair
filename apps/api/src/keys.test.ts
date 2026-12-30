// Server key hierarchy (keys.ts): one master key, independent subkeys per purpose, no fallback key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { KEY_PURPOSES, ServerKeys, makeKms, parseKey32 } from "./keys.ts";
import { EnvKms } from "./crm/secrets.ts";

const good = () => randomBytes(32).toString("base64");

// @relation(REQ-F-002, scope=range_start)
test("LEADFAIR_MASTER_KEY is required in every mode; there is no built-in fallback", () => {
  for (const NODE_ENV of [undefined, "development", "test", "production"]) {
    assert.throws(() => ServerKeys.fromEnv({ NODE_ENV }), /LEADFAIR_MASTER_KEY is not set/, String(NODE_ENV));
    assert.ok(ServerKeys.fromEnv({ NODE_ENV, LEADFAIR_MASTER_KEY: good() }), String(NODE_ENV));
  }
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("the master key must be 32 random bytes in base64 or base64url", () => {
  const raw = randomBytes(32);
  assert.deepEqual(parseKey32(raw.toString("base64")), raw);
  assert.deepEqual(parseKey32(raw.toString("base64url")), raw);
  for (const bad of [
    "replace-me",
    raw.toString("hex"),
    randomBytes(16).toString("base64"),
    randomBytes(33).toString("base64"),
  ]) {
    assert.throws(() => ServerKeys.fromEnv({ LEADFAIR_MASTER_KEY: bad }), /32 bytes/, bad);
  }
  // valid length, but obviously not random
  assert.throws(
    () => ServerKeys.fromEnv({ LEADFAIR_MASTER_KEY: Buffer.alloc(32, 7).toString("base64") }),
    /not random enough/,
  );
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("each purpose gets its own stable subkey; another master key gives other subkeys", () => {
  const m = good();
  const a = ServerKeys.fromEnv({ LEADFAIR_MASTER_KEY: m });
  const b = ServerKeys.fromEnv({ LEADFAIR_MASTER_KEY: m });
  const c = ServerKeys.random();
  const subkeys = KEY_PURPOSES.map((p) => a.derive(p).toString("hex"));
  assert.equal(new Set(subkeys).size, KEY_PURPOSES.length, "no two purposes share a key");
  for (const p of KEY_PURPOSES) {
    assert.equal(a.derive(p).length, 32);
    assert.deepEqual(a.derive(p), b.derive(p), `${p} is stable for one master key`);
    assert.notDeepEqual(a.derive(p), c.derive(p), `${p} differs for another master key`);
  }
  assert.equal(a.hashSecret, b.hashSecret);
  assert.notEqual(a.hashSecret, m, "the hash secret is a subkey, not the master key itself");
});
// @relation(REQ-F-002, scope=range_end)

// @relation(REQ-F-002, scope=range_start)
test("KMS_PROVIDER: env by default, unknown providers refused", async () => {
  const keys = ServerKeys.random();
  const kms = makeKms(keys, {});
  assert.ok(kms instanceof EnvKms);
  const dk = await kms.generateDataKey({ tenantId: "t" });
  assert.deepEqual(await makeKms(keys, { KMS_PROVIDER: "env" }).decrypt(dk.wrapped, { tenantId: "t" }), dk.plaintext);
  assert.throws(() => makeKms(keys, { KMS_PROVIDER: "aws" }), /not supported/);
});
// @relation(REQ-F-002, scope=range_end)
