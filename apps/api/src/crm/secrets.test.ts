// Envelope encryption (SPEC-12 "per-tenant KMS"): data keys are wrapped per tenant and only unwrap for it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { EnvKms } from "./secrets.ts";

// @relation(REQ-F-002, scope=range_start)
test("tenant data keys: wrapped per tenant, tamper-evident, bound to the KMS key", async () => {
  const kms = new EnvKms(randomBytes(32));
  const a = await kms.generateDataKey({ tenantId: "a" });
  assert.deepEqual(await kms.decrypt(a.wrapped, { tenantId: "a" }), a.plaintext);
  await assert.rejects(kms.decrypt(a.wrapped, { tenantId: "b" }), "bound to its tenant");
  const tampered = Buffer.from(a.wrapped);
  tampered[tampered.length - 1]! ^= 1;
  await assert.rejects(kms.decrypt(tampered, { tenantId: "a" }), "tampering is detected");
  await assert.rejects(
    new EnvKms(randomBytes(32)).decrypt(a.wrapped, { tenantId: "a" }),
    "another master key cannot unwrap",
  );
  assert.throws(() => new EnvKms(randomBytes(16)), /32 bytes/);
});
// @relation(REQ-F-002, scope=range_end)
