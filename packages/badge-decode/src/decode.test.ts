// @relation(TST-015, REQ-F-022, TST-054, REQ-NF-006, scope=file)
// Decoder conformance set (SPEC-13):
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { compilePatterns, decodeBadge, displayName, unsafePatternReason } from "./index.ts";

// @relation(TST-015, TST-054, REQ-F-022, REQ-NF-006, scope=range_start)
describe("decoder conformance set (100% decode)", () => {
  const cases: [string, string, (d: ReturnType<typeof decodeBadge>) => void][] = [
    [
      "vCard 3.0",
      "BEGIN:VCARD\r\nVERSION:3.0\r\nN:Becker;Anna;;;\r\nFN:Anna Becker\r\nORG:Kessler Antriebstechnik GmbH\r\nTITLE:Head of Procurement\r\nEMAIL;TYPE=WORK:a.becker@kessler-antriebe.example\r\nTEL;TYPE=CELL:+49 170 1234567\r\nEND:VCARD",
      (d) => {
        assert.equal(d.kind, "vcard");
        if (d.kind === "vcard")
          assert.deepEqual(
            [d.fields.firstName, d.fields.lastName, d.fields.company, d.fields.mobile],
            ["Anna", "Becker", "Kessler Antriebstechnik GmbH", "+49 170 1234567"],
          );
      },
    ],
    [
      "vCard 4.0 folded",
      "BEGIN:VCARD\nVERSION:4.0\nFN:Kenji Sato\nORG:Daido\n  Robotics\nEMAIL:k.sato@daido-robotics.example\nEND:VCARD",
      (d) => {
        assert.equal(d.kind, "vcard");
        if (d.kind === "vcard") assert.equal(d.fields.company, "Daido Robotics");
      },
    ],
    [
      "vCard 2.1",
      "BEGIN:VCARD\nVERSION:2.1\nN:Weber;Jonas\nTEL;WORK;VOICE:+49 511 1\nEND:VCARD",
      (d) => assert.equal(d.kind === "vcard" && d.fields.phone, "+49 511 1"),
    ],
    [
      "MeCard",
      "MECARD:N:Lambert,Pierre;EMAIL:p@arvel-automation.example;TEL:+33 1 2;ORG:Arvel Automation;;",
      (d) => {
        assert.equal(d.kind, "mecard");
        if (d.kind === "mecard")
          assert.deepEqual(
            [d.fields.firstName, d.fields.lastName, d.fields.company],
            ["Pierre", "Lambert", "Arvel Automation"],
          );
      },
    ],
    [
      "URL",
      "https://card.example/u/anna",
      (d) => assert.equal(d.kind === "url" && d.url, "https://card.example/u/anna"),
    ],
    ["pretix pseudonymization id", "MQLJKW8VU3", (d) => assert.deepEqual(d.kind === "badge_id" && d.id, "MQLJKW8VU3")],
    ["pretix ticket secret", "z3fsn8jyufm5kpk768q69gkbyr5f4h6w", (d) => assert.equal(d.kind, "badge_id")],
    ["organiser barcode with whitespace", "  LC-1001\n", (d) => assert.equal(d.kind === "badge_id" && d.id, "LC-1001")],
    ["empty", "   ", (d) => assert.equal(d.kind, "empty")],
    ["free text is not an id", "hello there\nsecond line", (d) => assert.equal(d.kind, "empty")],
  ];
  for (const [name, payload, check] of cases) test(name, () => check(decodeBadge(payload)));

  test("admin pattern (no code): capture group becomes the id, tagged with the provider", () => {
    const d = decodeBadge("HM27|A-778812|VIS", [{ regex: String.raw`HM27\|([A-Z]-\d+)\|\w+`, provider: "http" }]);
    assert.deepEqual(d.kind === "badge_id" && [d.id, d.provider], ["A-778812", "http"]);
    const whole = decodeBadge("X12345", [{ regex: String.raw`X\d{5}` }]);
    assert.equal(whole.kind === "badge_id" && whole.id, "X12345");
    assert.throws(() => compilePatterns([{ regex: "(" }]));
  });

  test("display name for the capture toast", () => {
    assert.equal(displayName({ firstName: "Anna", lastName: "Becker" }), "Anna Becker");
    assert.equal(displayName({ company: "X" }), null);
  });
});
// @relation(TST-015, TST-054, REQ-F-022, REQ-NF-006, scope=range_end)

describe("ReDoS: admin patterns", () => {
  test("exponential and backtracking-heavy constructs are refused at save time", () => {
    for (const r of ["(a+)+b", "(a|ab)*c", "(\\w+)*$", "(x)\\1", "(?=a)b", "a*a*a*a*a*b"])
      assert.ok(unsafePatternReason(r), r);
    for (const r of ["HM27\\|([A-Z]-\\d+)\\|\\w+", "X\\d{5}", "([a-z]+)-(\\d+)"])
      assert.equal(unsafePatternReason(r), null, r);
  });
});
