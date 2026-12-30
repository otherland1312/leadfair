// Console office pure helpers: names (never a key or e-mail), the same-person field rows and reason,
// the parity scanner.
import { test } from "node:test";
import assert from "node:assert/strict";
import { capturedByName, nameFromEmail } from "./names.ts";
import { compareRows, normaliseSide, reasonParts } from "./same-person.ts";
import { normalisePath, scanSources } from "./parity.ts";
import { confidenceWord } from "./routes.ts";

test("capturer by name: display name, else a name from the e-mail's local part; devices by key name, never the key", () => {
  assert.equal(nameFromEmail("jonas.weber@kessler.example"), "Jonas Weber");
  assert.equal(nameFromEmail("m_schulz+fair@x.de"), "M Schulz");
  assert.deepEqual(
    capturedByName({ captured_by_principal: "user:1", member_display_name: "Jonas Weber", member_email: "j@x.de" }),
    { kind: "member", name: "Jonas Weber" },
  );
  assert.deepEqual(
    capturedByName({ captured_by_principal: "user:1", member_display_name: null, member_email: "anna.becker@x.de" }),
    { kind: "member", name: "Anna Becker" },
  );
  assert.deepEqual(capturedByName({ captured_by_principal: "apikey:1", key_name: "Booth phone 2" }), {
    kind: "device",
    name: "Booth phone 2",
  });
  assert.deepEqual(capturedByName({ captured_by_principal: "apikey:1", key_name: "lfk_abc_secret" }), {
    kind: "device",
    name: null,
  });
  for (const r of [
    capturedByName({ captured_by_principal: "user:1", member_email: "a@b.de" }),
    capturedByName({ captured_by_principal: "apikey:x", key_name: "Tablet" }),
  ])
    assert.ok(!String(r.name).includes("@"));
});

// @relation(US-311-AC1, scope=range_start)
test("field rows and the reason: same name, different company (CRM field names normalised)", () => {
  const left = normaliseSide({ firstName: "Rena", lastName: "Rasch", company: "Other Holding GmbH" });
  const right = normaliseSide({
    firstname: "Rena",
    LastName: "Räsch".replace("ä", "a"),
    Company: "Alpha GmbH",
    Email: "rena@alpha.test",
  });
  const rows = compareRows(left, right);
  assert.deepEqual(
    rows.map((r) => [r.field, r.match]),
    [
      ["firstName", "same"],
      ["lastName", "same"],
      ["company", "different"],
      ["email", "missing"],
    ],
  );
  assert.deepEqual(reasonParts(rows), { same: ["name"], different: ["company"] });
  assert.deepEqual(
    reasonParts(
      compareRows(
        { firstName: "Peter", lastName: "P", email: "a@b.de" },
        { firstName: "Paula", lastName: "P", email: "A@b.de" },
      ),
    ),
    { same: ["email"], different: ["name"] },
  );
});
// @relation(US-311-AC1, scope=range_end)

// @relation(US-302, scope=range_start)
test("confidence in words", () => {
  assert.deepEqual([0.95, 0.75, 0.4, null].map(confidenceWord), ["sure", "likely", "unsure", "unknown"]);
});
// @relation(US-302, scope=range_end)

// @relation(US-421-AC3, scope=range_start)
test("parity scanner: literal methods, template paths normalised, OpenAPI braces", () => {
  assert.equal(
    normalisePath("/v1/webhooks/{webhookId}/deliveries/{deliveryId}/redeliver"),
    "/v1/webhooks/:p/deliveries/:p/redeliver",
  );
  assert.equal(normalisePath("/api/events/:id/clone"), "/api/events/:p/clone");
  const r = scanSources([
    {
      path: "a.tsx",
      text: 'await api<{ n: number }>("POST", `/api/leads/${id}/review`, { action });\nv1("PATCH", `/v1/leads/${id}`, body);\napi("GET", "/api/x");',
    },
  ]);
  assert.deepEqual(
    r.writes.map((w) => `${w.method} ${w.path}`),
    ["POST /api/leads/:p/review", "PATCH /v1/leads/:p"],
  );
});
// @relation(US-421-AC3, scope=range_end)
