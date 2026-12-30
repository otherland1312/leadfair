// @relation(US-242-AC3, scope=file)
// Identity unit tests: TOTP (RFC 6238 vectors), sealing, token format, phone session lifetime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DAY, DEVICE_MAX_MS, EVENT_GRACE_MS, deviceSessionExpiry, eventEnd } from "./session.ts";
import { base32, fromBase32, hotp, seal, totp, unseal, verifyTotp } from "./totp.ts";
import { newToken, parseToken } from "./tokens.ts";

// @relation(US-412, scope=range_start)
test("TOTP matches the RFC 6238 SHA-1 vectors; +-1 step drift; malformed codes refused", () => {
  const k = Buffer.from("12345678901234567890");
  assert.equal(totp(k, 59_000), "287082");
  assert.equal(totp(k, 1_111_111_109_000), "081804");
  assert.equal(hotp(k, 0), "755224");
  assert.equal(verifyTotp(k, "287082", 59_000 + 30_000), 1);
  assert.equal(verifyTotp(k, "287082", 59_000 + 90_000), null);
  assert.equal(verifyTotp(k, "28708", 59_000), null);
  assert.deepEqual(fromBase32(base32(k)), k);
});
// @relation(US-412, scope=range_end)

// @relation(US-412, scope=range_start)
test("a sealed secret opens only for the same identity and server secret", () => {
  const key = randomBytes(32);
  const s = seal(key, "iss|alice", Buffer.from("abc"));
  assert.equal(unseal(key, "iss|alice", s).toString(), "abc");
  assert.throws(() => unseal(key, "iss|mallory", s));
  assert.throws(() => unseal(randomBytes(32), "iss|alice", s));
});
// @relation(US-412, scope=range_end)

test("tokens: prefix-bound, only the hash is derived", () => {
  const t = newToken("lfi");
  assert.deepEqual(parseToken("lfi", t.token), { id: t.id, secretHash: t.secretHash });
  assert.equal(parseToken("lfs", t.token), null, "an invite is not a session");
  assert.equal(parseToken("lfi", t.token + "x"), null);
});

// @relation(US-242-AC3, scope=range_start)
test("a phone session covers the event window + 2 days, at least 14 days, at most 180", () => {
  const now = Date.UTC(2027, 3, 1);
  const end = eventEnd("2027-04-16")!;
  assert.equal(end, Date.UTC(2027, 3, 17, 1));
  assert.equal(deviceSessionExpiry(now, [end]), end + EVENT_GRACE_MS);
  assert.equal(deviceSessionExpiry(now, [null]), now + 14 * DAY);
  assert.equal(deviceSessionExpiry(now, [now + 400 * DAY]), now + DEVICE_MAX_MS);
  // a signed-in day inside the window: still valid on the last day + 2 (clock advanced day by day)
  for (let t = now; t < end + EVENT_GRACE_MS; t += DAY) assert.ok(deviceSessionExpiry(now, [end]) > t);
});
// @relation(US-242-AC3, scope=range_end)
