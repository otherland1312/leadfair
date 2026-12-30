// @relation(REQ-F-081, TST-041, REQ-NF-074, TST-087, scope=file)
// Webhook signatures and retry policy (SPEC-18 unit test hook).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { EgressRefused, EgressTimeout } from "@leadfair/egress";
import { classifyError, DEFAULT_RETRY, nextDelayMs, webhookEgressFromEnv } from "./deliver.ts";
import { newWebhookSecret, sign, signatureHeader, verifyWebhook } from "./signature.ts";

// @relation(REQ-F-081, TST-041, scope=range_start)
describe("Standard Webhooks signatures", () => {
  test("matches the Standard Webhooks reference vector", () => {
    assert.equal(
      sign(
        "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
        "msg_p5jXN8AQM9LWM0D4loKWxJek",
        1614265330,
        '{"test": 2432232314}',
      ),
      "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    );
  });

  test("verify: any active secret, fresh timestamp, exact body, id and timestamp bound (property)", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 300 }),
        fc.uuid(),
        fc.integer({ min: 1_600_000_000, max: 2_000_000_000 }),
        (body, id, ts) => {
          const a = newWebhookSecret();
          const b = newWebhookSecret();
          const sig = signatureHeader([a, b], id, ts, body);
          const h = { id, timestamp: String(ts), signature: sig, body };
          assert.ok(verifyWebhook(a, h, { nowSec: ts }) && verifyWebhook(b, h, { nowSec: ts + 299 }));
          assert.ok(!verifyWebhook(newWebhookSecret(), h, { nowSec: ts }), "unknown secret");
          assert.ok(!verifyWebhook(a, h, { nowSec: ts + 301 }), "stale (replay)");
          assert.ok(!verifyWebhook(a, h, { nowSec: ts - 301 }), "from the future");
          assert.ok(!verifyWebhook(a, { ...h, body: `${body} ` }, { nowSec: ts }), "body changed");
          assert.ok(!verifyWebhook(a, { ...h, id: `${id}x` }, { nowSec: ts }), "id changed");
          assert.ok(!verifyWebhook(a, { ...h, timestamp: String(ts + 1) }, { nowSec: ts }), "timestamp changed");
          assert.ok(
            !verifyWebhook(a, { ...h, signature: sig.replaceAll("v1,", "v2,") }, { nowSec: ts }),
            "unknown version",
          );
        },
      ),
      { numRuns: 200 },
    );
  });

  test("secrets are 32 random bytes; malformed secrets are refused", () => {
    const s = newWebhookSecret();
    assert.equal(Buffer.from(s.slice(6), "base64").length, 32);
    assert.notEqual(s, newWebhookSecret());
    assert.throws(() => sign("nope", "i", 1, "b"));
    assert.throws(() => sign("whsec_c2hvcnQ=", "i", 1, "b"), /too short/);
    assert.ok(!verifyWebhook(s, { id: "i", timestamp: "1e9", signature: "v1,x", body: "" }));
  });
});
// @relation(REQ-F-081, TST-041, scope=range_end)

// @relation(REQ-NF-074, TST-087, scope=range_start)
describe("retry policy", () => {
  test("exponential (10 s x 3^n), capped at 1 h, jitter within +-25 %; 24 h hold about 30 attempts", () => {
    const mid = (n: number) => nextDelayMs(n, DEFAULT_RETRY, () => 0.5);
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 7, 8].map(mid),
      [10_000, 30_000, 90_000, 270_000, 810_000, 2_430_000, 3_600_000, 3_600_000],
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 60 }),
        fc.double({ min: 0, max: 1, noNaN: true, maxExcluded: true }),
        (n, r) => {
          const d = nextDelayMs(n, DEFAULT_RETRY, () => r);
          const base = Math.min(DEFAULT_RETRY.capMs, DEFAULT_RETRY.baseMs * DEFAULT_RETRY.factor ** (n - 1));
          assert.ok(d >= base * 0.75 - 1 && d <= base * 1.25 + 1, `${n} ${d}`);
        },
      ),
    );
    let t = 0;
    let attempts = 1;
    while (t < DEFAULT_RETRY.maxAgeMs) {
      t += mid(attempts);
      attempts++;
    }
    assert.ok(attempts >= 25 && attempts <= 35, String(attempts));
  });

  test("errors are classified without response bodies or resolver details", () => {
    assert.equal(classifyError(new EgressTimeout("x")), "timeout");
    // the delivery log (API-visible) gets the class only, not the resolver's answer
    assert.equal(classifyError(new EgressRefused("target address is not public")), "egress_refused");
    assert.equal(classifyError(Object.assign(new Error(), { code: "ECONNREFUSED" })), "connection_refused");
    assert.equal(classifyError(Object.assign(new Error(), { code: "ECONNRESET" })), "connection_reset");
    assert.equal(classifyError(Object.assign(new Error(), { code: "ERR_TLS_CERT_ALTNAME_INVALID" })), "tls_error");
    assert.equal(classifyError(new Error("secret response text")), "network_error");
  });

  test("production refuses the http/private egress overrides; ports and deadline", () => {
    assert.throws(
      () => webhookEgressFromEnv({ NODE_ENV: "production", WEBHOOK_EGRESS_ALLOW_PRIVATE: "true" }),
      /refused in production/,
    );
    assert.throws(
      () => webhookEgressFromEnv({ NODE_ENV: "production", WEBHOOK_EGRESS_ALLOW_HTTP: "true" }),
      /refused in production/,
    );
    // ports 443/8443 only; a 5 s deadline per attempt
    assert.deepEqual(webhookEgressFromEnv({ NODE_ENV: "production" }), {
      allowHttp: false,
      allowPrivate: false,
      allowPorts: [443, 8443],
      timeoutMs: 5_000,
      maxBytes: 65_536,
    });
  });
});
// @relation(REQ-NF-074, TST-087, scope=range_end)
