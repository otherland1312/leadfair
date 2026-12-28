// Global input length limits on capture fields: the domain schema holds the same caps as the sync
// contract, /v1 and the CSV import (500 per contact field), plus bounded notes and answers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Answers, ContactFields, INPUT_LIMITS, Lead } from "./index.ts";

const lead = (over: Record<string, unknown> = {}) => ({
  id: randomUUID(),
  eventId: "e",
  source: "manual",
  contact: {},
  answers: {},
  capturedBy: "Lisa",
  capturedAt: "2026-12-04T10:00:00Z",
  ...over,
});

test("contact fields: 500 characters pass, 501 (or a 40 000-character name) are refused", () => {
  assert.equal(INPUT_LIMITS.contactField, 500);
  for (const k of ["firstName", "lastName", "company", "email", "jobTitle", "street", "city"]) {
    assert.ok(ContactFields.safeParse({ [k]: "x".repeat(500) }).success, k);
    assert.ok(!ContactFields.safeParse({ [k]: "x".repeat(501) }).success, k);
  }
  assert.ok(!Lead.safeParse(lead({ contact: { firstName: "N".repeat(40_000), company: "C".repeat(40_000) } })).success);
  assert.ok(Lead.safeParse(lead({ contact: { firstName: "Max", company: "Müller Hydraulik GmbH" } })).success);
});

test("free text: notes up to 10 000, answers up to 10 000 per text, 100 options of 500, question ids up to 200; raw QR 10 000", () => {
  assert.ok(Lead.safeParse(lead({ notes: "n".repeat(10_000) })).success);
  assert.ok(!Lead.safeParse(lead({ notes: "n".repeat(10_001) })).success);
  assert.ok(Answers.safeParse({ interest: "a".repeat(10_000), size: 3, ok: true, multi: ["a", "b"] }).success);
  assert.ok(!Answers.safeParse({ interest: "a".repeat(10_001) }).success);
  assert.ok(!Answers.safeParse({ multi: Array.from({ length: 101 }, () => "x") }).success);
  assert.ok(!Answers.safeParse({ multi: ["x".repeat(501)] }).success);
  assert.ok(!Answers.safeParse({ ["q".repeat(201)]: "x" }).success);
  assert.ok(!Lead.safeParse(lead({ rawQr: "q".repeat(10_001) })).success);
});
