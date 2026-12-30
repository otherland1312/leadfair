// @relation(TST-035, REQ-F-066, scope=file)
// Export serialisers (unit): CSV, vCard, XLSX from the same rows.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inflateRawSync } from "node:zlib";
import type { Lead, Questionnaire } from "@leadfair/domain";
import { exportTable, toCsv, toVcf, toXlsx, zip, type ExportEvent, type ExportLead } from "./export.ts";

const q: Questionnaire = {
  id: "q",
  title: "Q",
  questions: [
    { id: "interest", label: "Interest", type: "multi", options: ["A", "B"] },
    { id: "budget", label: "Budget?", type: "boolean" },
  ],
  scoreRules: [{ question: "budget", equals: true, points: 50 }],
};
const events = new Map<string, ExportEvent>([["e1", { id: "e1", name: "Messe 1", questionnaire: q }]]);
const lead = (over: Partial<Lead>): ExportLead => ({
  eventId: "e1",
  sync: { status: "pending" },
  lead: {
    id: "11111111-1111-4111-8111-111111111111",
    eventId: "e1",
    source: "card",
    contact: {},
    answers: {},
    capturedBy: "b1",
    capturedAt: "2026-11-27T10:00:00.000Z",
    ...over,
  } as Lead,
});

// @relation(TST-035, REQ-F-066, scope=range_start)
test("rows: every report, all contact fields, score, consent and one column per question", () => {
  const t = exportTable(
    [
      lead({
        contact: { lastName: "X", zip: "30159" },
        answers: { interest: ["A", "B"], budget: true },
        consent: { marketingEmail: true, capturedAt: "t", noticeVersion: "v1" },
      }),
      lead({ id: "2" as never }),
    ],
    events,
  );
  assert.equal(t.rows.length, 2);
  const row = Object.fromEntries(t.header.map((h, i) => [h, t.rows[0]![i]]));
  assert.equal(row.zip, "30159");
  assert.equal(row.score, 50);
  // the export shows the derived permission; a booth tick alone (no DOI click) is not one
  assert.equal(row.consentMarketingEmail, false);
  const ok = Object.fromEntries(
    exportTable(
      [
        {
          ...lead({ consent: { marketingEmail: true, capturedAt: "t", noticeVersion: "v1" } }),
          marketingPermission: true,
        },
      ],
      events,
    ).rows[0]!.map((v, i) => [t.header[i]!, v]),
  );
  assert.equal(ok.consentMarketingEmail, true);
  assert.equal(row["Interest (interest)"], "A; B");
  assert.equal(row["Budget? (budget)"], "yes");
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("CSV quotes every cell and neutralises formulas", () => {
  const csv = toCsv({
    header: ["a", "b"],
    rows: [
      ["=1+1", 'say "hi"'],
      ["-2", null],
    ],
  });
  assert.equal(csv, `"a","b"\r\n"'=1+1","say ""hi"""\r\n"-2",""`, "a plain number stays a number");
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("vCard escapes separators and folds long lines on character boundaries", () => {
  const v = toVcf(
    [
      lead({
        contact: { firstName: "Ä;B", lastName: "C,D", company: "x".repeat(10) + "ü".repeat(60), email: "e@x.de" },
        notes: "line1\nline2",
      }),
    ],
    events,
  );
  assert.match(v, /^BEGIN:VCARD\r\nVERSION:3\.0\r\nN:C\\,D;Ä\\;B;;;\r\n/);
  for (const line of v.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, line);
  const unfolded = v.replace(/\r\n /g, "");
  assert.ok(unfolded.includes(`ORG:${"x".repeat(10)}${"ü".repeat(60)}`), "folding keeps multi-byte characters intact");
  assert.match(unfolded, /NOTE:Event: Messe 1\\nScore: 0\/100\\nMarketing email consent: no\\nNotes: line1\\nline2/);
  assert.equal(toVcf([], events), "");
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("XLSX is a zip with the SpreadsheetML parts; strings are inline, never formulas", () => {
  const buf = toXlsx({
    header: ["h1", "h2"],
    rows: [
      ["=SUM(A1)", 3],
      [true, null],
    ],
  });
  const parts = new Map<string, string>();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const name = buf.subarray(p + 30, p + 30 + nameLen).toString();
    parts.set(name, inflateRawSync(buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size)).toString());
    p += 30 + nameLen + size;
  }
  assert.deepEqual(
    [...parts.keys()],
    [
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/styles.xml",
      "xl/worksheets/sheet1.xml",
    ],
  );
  const sheet = parts.get("xl/worksheets/sheet1.xml")!;
  assert.match(
    sheet,
    /<c r="A2" t="inlineStr"><is><t xml:space="preserve">=SUM\(A1\)<\/t><\/is><\/c><c r="B2"><v>3<\/v><\/c>/,
  );
  assert.match(sheet, /<c r="A3" t="b"><v>1<\/v><\/c>/);
  assert.match(sheet, /<dimension ref="A1:B3"\/>/);
});
// @relation(TST-035, REQ-F-066, scope=range_end)

test("zip writer: central directory points at every entry", () => {
  const z = zip([
    ["a.txt", Buffer.from("hello")],
    ["b/c.txt", Buffer.from("world")],
  ]);
  const eocd = z.length - 22;
  assert.equal(z.readUInt32LE(eocd), 0x06054b50);
  assert.equal(z.readUInt16LE(eocd + 10), 2);
});

// @relation(TST-035, REQ-F-066, scope=range_start)
test("vCard: a lone CR or LF never starts a new property", () => {
  const v = toVcf([lead({ contact: { lastName: "A", company: "Evil\rTEL:+1900555\rX", jobTitle: "a\nb" } })], events);
  assert.ok(!/\r(?!\n)/.test(v), "no bare CR");
  assert.ok(!v.split("\r\n").some((l) => l.startsWith("TEL:+1900")), "no injected property");
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("CSV keeps phone numbers raw and still neutralises formulas", () => {
  const csv = toCsv({
    header: ["p"],
    rows: [["+49 511 123456"], ["-2+3"], ["=1+1"], ["@SUM(1)"], ["+cmd|x"], ["\tx"]],
  });
  assert.deepEqual(csv.split("\r\n").slice(1), [
    `"+49 511 123456"`,
    `"'-2+3"`,
    `"'=1+1"`,
    `"'@SUM(1)"`,
    `"'+cmd|x"`,
    `"'\tx"`,
  ]);
});
// @relation(TST-035, REQ-F-066, scope=range_end)
