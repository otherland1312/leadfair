// @relation(REQ-F-066, TST-035, scope=file)
// Exports on all plans: CSV, Excel and vCard contain every report of the
// selection with all contact fields, score, consent, notes and questionnaire answers.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { harness, type Harness } from "../helpers/harness.ts";
import { unzip, xlsxText } from "../helpers/zip.ts";

let h: Harness;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
const leads: any[] = [];
before(async () => {
  h = await harness({ worker: false });
  ws = await h.workspace("Expco");
  leads.push(
    h.lead(ws.eventId, {
      contact: {
        firstName: "Jürgen",
        lastName: "Müller-Lüdenscheidt",
        email: "j@expco.test",
        company: "Expco; Sonder, Zeichen GmbH",
        jobTitle: "Leiter\nEinkauf",
        phone: "+49 511 1",
        mobile: "+49 170 2",
        street: "Am Markt 1",
        city: "Hannover",
        zip: "30159",
        country: "Germany",
        website: "https://expco.test",
      },
      notes: "Rückruf am Montag",
    }),
    h.lead(ws.eventId, {
      contact: { firstName: "=cmd()", lastName: "Formel", email: "f@expco.test" },
      consent: undefined,
      answers: { interest: ["Software", "Service"], sw_users: 12, followup: "Call" },
    }),
    h.lead(ws.eventId, { completedAt: undefined, contact: { lastName: "Entwurf" } }),
  );
  for (const l of leads)
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
});
after(() => h?.stop());

// @relation(TST-035, REQ-F-066, scope=range_start)
test("CSV: every report, all fields, answer columns, formula injection neutralised", async () => {
  const r = await h.call("GET", "/api/leads.csv", { token: ws.deviceKey });
  assert.equal(r.status, 200);
  assert.ok(r.text.startsWith("﻿"), "UTF-8 BOM for Excel");
  const lines = r.text.slice(1).split("\r\n");
  const header = lines[0]!.split(",").map((x) => JSON.parse(x));
  for (const col of [
    "firstName",
    "street",
    "zip",
    "website",
    "score",
    "consentMarketingEmail",
    "notes",
    "Interest (interest)",
    "Software users (sw_users)",
    "sync",
  ]) {
    assert.ok(
      header.some((h: string) => h === col || h.endsWith(`(${col.match(/\((.*)\)/)?.[1]})`)),
      `${col} in ${header.join("|")}`,
    );
  }
  assert.equal(lines.length, 4, "three reports, drafts included");
  assert.match(r.text, /"Expco; Sonder, Zeichen GmbH"/);
  assert.match(r.text, /"Leiter\nEinkauf"/);
  assert.match(r.text, /"'=cmd\(\)"/);
  assert.match(r.text, /"Software; Service"/);
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("Excel: a valid XLSX package with a bold header row and every report", async () => {
  const r = await h.call("GET", "/api/leads.xlsx", { token: ws.deviceKey });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("content-type"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
  const files = unzip(r.buf);
  assert.deepEqual([...files.keys()].sort(), [
    "[Content_Types].xml",
    "_rels/.rels",
    "xl/_rels/workbook.xml.rels",
    "xl/styles.xml",
    "xl/workbook.xml",
    "xl/worksheets/sheet1.xml",
  ]);
  const sheet = files.get("xl/worksheets/sheet1.xml")!;
  assert.equal((sheet.match(/<row /g) ?? []).length, 4);
  assert.match(sheet, /<c r="A1" s="1" t="inlineStr">/);
  assert.ok(!/<f>/.test(sheet), "no formula cells");
  const text = xlsxText(r.buf);
  assert.ok(text.includes("Müller-Lüdenscheidt") && text.includes("=cmd()") && text.includes("Rückruf am Montag"));
  assert.match(sheet, /<c r="Y\d"><v>12<\/v><\/c>/, "numbers are numbers (sw_users)");
  // consent = the derived marketing permission (false here: no DOI click), still a boolean cell
  assert.match(sheet, /<c r="T\d" t="b"><v>[01]<\/v><\/c>/, "booleans are booleans (consent)");
});
// @relation(TST-035, REQ-F-066, scope=range_end)

// @relation(TST-035, REQ-F-066, scope=range_start)
test("vCard 3.0: one card per report, escaped, folded at 75 octets, note with score and consent", async () => {
  const r = await h.call("GET", "/api/leads.vcf", { token: ws.deviceKey });
  assert.equal(r.status, 200);
  const cards = r.text.split("END:VCARD\r\n").filter(Boolean);
  assert.equal(cards.length, 3);
  const c1 = cards.find((c) => c.includes("Müller"))!.replace(/\r\n /g, "");
  assert.match(c1, /N:Müller-Lüdenscheidt;Jürgen;;;/);
  assert.match(c1, /ORG:Expco\\; Sonder\\, Zeichen GmbH/);
  assert.match(c1, /TITLE:Leiter\\nEinkauf/);
  assert.match(c1, /TEL;TYPE=CELL:\+49 170 2/);
  assert.match(c1, /ADR;TYPE=WORK:;;Am Markt 1;Hannover;;30159;Germany/);
  assert.match(
    c1,
    /NOTE:Event: Expco Messe\\nScore: \d+\/100\\nMarketing email consent: not yet/,
    "booth consent without the DOI click",
  );
  for (const line of r.text.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, `line too long: ${line}`);
  const ev = await h.call("GET", `/api/leads.vcf?event=${ws.eventId}`, { token: ws.deviceKey });
  assert.equal(ev.text, r.text);
  const audit = (await h.call("GET", "/api/audit?entity=lead&limit=100", { token: ws.ownerToken })).json as any[];
  assert.deepEqual([...new Set(audit.filter((a) => a.action === "lead.exported").map((a) => a.diff.format))].sort(), [
    "csv",
    "vcf",
    "xlsx",
  ]);
});
// @relation(TST-035, REQ-F-066, scope=range_end)
