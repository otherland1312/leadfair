// @relation(REQ-F-103, scope=file)
// SPEC-24 unit tests: retention defaults and the policy schema; subject hashing is
// keyed and normalised; the PII inventory merges the CRM plan without losing a table.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RETENTION, RetentionRules } from "./retention.ts";
import { normPhone, subjectHash } from "./erasure.ts";
import { PII_PLAN } from "./pii.ts";
import { CRM_PII_TABLES } from "../crm/erasure.ts";
import { maskSubject } from "./mask.ts";

// @relation(TST-048, REQ-F-103, scope=range_start)
test("retention defaults: card images 90 d, unqualified leads 12 months; the schema refuses nonsense", () => {
  assert.equal(DEFAULT_RETENTION.cardImagesDays, 90);
  assert.equal(DEFAULT_RETENTION.unqualifiedLeadsDays, 365);
  assert.equal(RetentionRules.safeParse(DEFAULT_RETENTION).success, true);
  assert.equal(RetentionRules.safeParse({ ...DEFAULT_RETENTION, cardImagesDays: 0 }).success, false);
  assert.equal(
    RetentionRules.safeParse({ ...DEFAULT_RETENTION, allLeadsDays: 7 }).success,
    false,
    "at least 30 days for whole leads",
  );
  assert.equal(
    RetentionRules.safeParse({ ...DEFAULT_RETENTION, auditDays: 1 }).success,
    false,
    "the audit log is not a retention knob (>= 365 d by design)",
  );
});
// @relation(TST-048, REQ-F-103, scope=range_end)

test("SPEC-24 subject hashes: keyed per tenant, normalised (case, spaces, 00 prefix)", () => {
  assert.equal(subjectHash("k1", "email", " Max@Muster.DE "), subjectHash("k1", "email", "max@muster.de"));
  assert.notEqual(
    subjectHash("k1", "email", "max@muster.de"),
    subjectHash("k2", "email", "max@muster.de"),
    "another tenant's key gives another hash",
  );
  assert.equal(normPhone("0049 (170) 555-0199"), "+491705550199");
  assert.match(subjectHash("k", "phone", "+49 170 5550199"), /^[0-9a-f]{64}$/);
  assert.equal(maskSubject("zora@subject.test"), "z***@subject.test");
  assert.equal(maskSubject("+49 170 5550199"), "***99");
});

test("SPEC-24 the inventory keeps every table of the CRM PII plan with a class", () => {
  for (const t of CRM_PII_TABLES) assert.ok(PII_PLAN[t]?.class, t);
  for (const [t, v] of Object.entries(PII_PLAN))
    assert.ok(["subject", "pseudonymous", "staff", "none"].includes(v.class) && v.how.length > 3, t);
});
