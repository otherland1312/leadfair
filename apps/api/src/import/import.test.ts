// @relation(US-316, scope=file)
// Organiser export parsing (CSV/XLSX, untrusted files) and the column guess.
import { test } from "node:test";
import assert from "node:assert/strict";
import { deflateRawSync } from "node:zlib";
import { toXlsx, zip } from "../export.ts";
import { ImportFileError, LIMITS, decodeText, detectKind, detectSeparator, parseFile, readCsv } from "./parse.ts";
import { applicableMapping, detectOrganiser, guessMapping, organiserKey, rowValues } from "./columns.ts";
import { reasonText } from "./routes.ts";
import { closest, fixFor, parsePicklist } from "../badge-setup/fixes.ts";
import { recordUrl, suggestion } from "../badge-setup/routes.ts";

const LS =
  "Besucher-ID;Anrede;Vorname;Nachname;Firma;Position;E-Mail;Telefon;PLZ;Ort;Land\r\nLS-100234;Frau;Anna;Becker;Kessler Antriebe GmbH;Einkauf;anna.becker@kessler.example;+49 511 1234;30159;Hannover;DE\r\n";

// @relation(US-316-AC1, scope=range_start)
test("CSV as German Excel writes it: semicolons, CRLF, Windows-1252", () => {
  const cp1252 = Buffer.from(LS.replace("Hannover", "Mönchengladbach"), "latin1");
  const t = parseFile("csv", cp1252);
  assert.deepEqual(t.headers.slice(0, 3), ["Besucher-ID", "Anrede", "Vorname"]);
  assert.equal(t.rows[0]![9], "Mönchengladbach");
  assert.equal(detectSeparator("a,b,c\n1,2,3"), ",");
  assert.equal(detectSeparator("a\tb\n1\t2"), "\t");
  assert.equal(decodeText(Buffer.from("﻿ä", "utf8")), "ä");
});
// @relation(US-316-AC1, scope=range_end)

// @relation(US-316-AC1, scope=range_start)
test("CSV quoting, embedded separators and line breaks, a title line above the header", () => {
  const csv =
    'Exhibitor lead export, Hannover Messe\n"Name","Company","Badge"\n"Becker, Anna","Kessler ""Antriebe""","B-1"\n"Weber\nJonas","A;B","B-2"\n\n';
  const t = parseFile("csv", Buffer.from(csv));
  assert.deepEqual(t.headers, ["Name", "Company", "Badge"]);
  assert.deepEqual(t.rows, [
    ["Becker, Anna", 'Kessler "Antriebe"', "B-1"],
    ["Weber Jonas", "A;B", "B-2"],
  ]);
});
// @relation(US-316-AC1, scope=range_end)

// @relation(US-316-AC1, scope=range_start)
test("XLSX: shared strings, inline strings, numbers, sparse cells, first sheet", () => {
  // our own writer (inline strings)
  const own = toXlsx({
    header: ["Badge ID", "First name", "Last name"],
    rows: [
      ["LS-1", "Anna", "Becker"],
      [12345, null, "Weber"],
    ],
  });
  const t = parseFile(detectKind("x.xlsx", own), own);
  assert.deepEqual(t.headers, ["Badge ID", "First name", "Last name"]);
  assert.deepEqual(t.rows, [
    ["LS-1", "Anna", "Becker"],
    ["12345", "", "Weber"],
  ]);
  // Excel-style: shared strings with a rich-text run and an entity, a gap (B missing), workbook rels
  const shared = `<sst><si><t>Badge</t></si><si><t>Firma</t></si><si><r><t>Kessler </t></r><r><t>&amp; S&#246;hne</t></r></si></sst>`;
  const sheet = `<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>4711</v></c><c r="C2" t="s"><v>2</v></c></row></sheetData></worksheet>`;
  const wb = `<workbook><sheets><sheet name="Leads" sheetId="1" r:id="rId7"/></sheets></workbook>`;
  const rels = `<Relationships><Relationship Id="rId7" Type="x" Target="worksheets/leads.xml"/></Relationships>`;
  const file = zip([
    ["xl/workbook.xml", Buffer.from(wb)],
    ["xl/_rels/workbook.xml.rels", Buffer.from(rels)],
    ["xl/sharedStrings.xml", Buffer.from(shared)],
    ["xl/worksheets/leads.xml", Buffer.from(sheet)],
  ]);
  const x = parseFile("xlsx", file);
  assert.deepEqual(x.headers, ["Badge", "#2", "Firma"]);
  assert.deepEqual(x.rows, [["4711", "", "Kessler & Söhne"]]);
});
// @relation(US-316-AC1, scope=range_end)

// @relation(US-316, scope=range_start)
test("S: an XLSX bomb is refused before it is unpacked in full", () => {
  const huge = Buffer.alloc(LIMITS.partBytes + 1024 * 1024, 0x20); // compresses to a few KB
  const sheet = Buffer.concat([Buffer.from("<worksheet><sheetData>"), huge, Buffer.from("</sheetData></worksheet>")]);
  const file = zip([["xl/worksheets/sheet1.xml", sheet]]);
  assert.ok(file.length < 200_000);
  assert.throws(
    () => parseFile("xlsx", file),
    (e: unknown) => e instanceof ImportFileError && e.code === "too_big",
  );
  // a lying zip header (tiny declared size) does not matter: the cap is on the output
  void deflateRawSync;
});
// @relation(US-316, scope=range_end)

// @relation(US-316, scope=range_start)
test("S: legacy and encrypted files, too many columns, not a table", () => {
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  assert.throws(
    () => detectKind("leads.xlsx", ole),
    (e: unknown) => e instanceof ImportFileError && e.code === "encrypted",
  );
  assert.throws(
    () => detectKind("leads.xls", ole),
    (e: unknown) => e instanceof ImportFileError && e.code === "unsupported",
  );
  const wide = Array.from({ length: 200 }, (_, i) => `c${i}`).join(",");
  assert.throws(
    () => readCsv(`${wide}\n${wide}`),
    (e: unknown) => e instanceof ImportFileError && e.code === "too_many_columns",
  );
  assert.throws(
    () => parseFile("csv", Buffer.from("just one line\n")),
    (e: unknown) => e instanceof ImportFileError && e.code === "not_a_table",
  );
  assert.throws(
    () => parseFile("xlsx", Buffer.from("PK\u0003\u0004 not a zip")),
    (e: unknown) => e instanceof ImportFileError && e.code === "bad_xlsx",
  );
});
// @relation(US-316, scope=range_end)

// @relation(US-316, scope=range_start)
test("S: control characters are removed, cells are capped", () => {
  const t = parseFile("csv", Buffer.from(`a,b\n"x\u0007y",${"z".repeat(5000)}\n`));
  assert.equal(t.rows[0]![0], "xy");
  assert.equal(t.rows[0]![1]!.length, LIMITS.cellChars);
});
// @relation(US-316, scope=range_end)

// @relation(US-316-AC3, scope=range_start)
test("the column guess for LeadSuccess / Scan2Lead / DMAG wording", () => {
  const headers = [
    "Besucher-ID",
    "Anrede",
    "Vorname",
    "Nachname",
    "Firma",
    "Position",
    "E-Mail",
    "Telefon",
    "PLZ",
    "Ort",
    "Land",
  ];
  assert.deepEqual(guessMapping(headers), {
    badgeId: "Besucher-ID",
    email: "E-Mail",
    firstName: "Vorname",
    lastName: "Nachname",
    salutation: "Anrede",
    company: "Firma",
    jobTitle: "Position",
    phone: "Telefon",
    zip: "PLZ",
    city: "Ort",
    country: "Land",
  });
  assert.deepEqual(guessMapping(["Ticket number", "Name", "Company", "Email address"]), {
    badgeId: "Ticket number",
    email: "Email address",
    fullName: "Name",
    company: "Company",
  });
  assert.equal(detectOrganiser(headers, "LeadSuccess_export.csv"), "leadsuccess");
  assert.equal(detectOrganiser(["Scan ID", "Name"], "export.xlsx"), "scan2lead");
  assert.equal(organiserKey("LeadSuccess (convey)"), "leadsuccess-convey");
  assert.equal(organiserKey("Messe Düsseldorf"), "messe-dusseldorf");
  assert.deepEqual(applicableMapping({ badgeId: "Besucher-ID", email: "gone" }, headers), { badgeId: "Besucher-ID" });
});
// @relation(US-316-AC3, scope=range_end)

// @relation(US-316-AC1, scope=range_start)
test("row values: full names split, salutation dropped, bad e-mail left out, sanitised", () => {
  const h = ["Badge", "Name", "Mail", "Web"];
  const m = { badgeId: "Badge", fullName: "Name", email: "Mail", website: "Web" } as const;
  assert.deepEqual(rowValues(h, ["LS 1", "Dr. Anna Maria Becker", "anna@x.example", "kessler.example"], m), {
    badgeId: "LS1",
    contact: {
      firstName: "Anna Maria",
      lastName: "Becker",
      email: "anna@x.example",
      website: "https://kessler.example",
    },
    badEmail: null,
  });
  assert.deepEqual(rowValues(h, ["", "Becker, Anna", "not-an-address", ""], m), {
    badgeId: null,
    contact: { firstName: "Anna", lastName: "Becker" },
    badEmail: "not-an-address",
  });
});
// @relation(US-316-AC1, scope=range_end)

// @relation(US-316-AC2, scope=range_start)
test("every reason has words", () => {
  for (const r of [
    "no_identity",
    "bad_email_only",
    "bad_email",
    "same_badge_as_row:4",
    "same_email_as_row:9",
    "nothing_new",
    "not_scanned",
    "changed_since",
    "in_crm",
    "without_answers",
    "by_email",
    "earlier_import",
    "kept_changed",
  ])
    assert.ok(reasonText(r).length > 10 && !reasonText(r).includes("_"), r);
  assert.equal(reasonText("same_badge_as_row:4"), "Same badge ID as row 4.");
  assert.equal(
    reasonText("bad_email|without_answers"),
    "The e-mail is not a valid address and was left out. Imported without answers to the required questions (organiser export).",
  );
});
// @relation(US-316-AC2, scope=range_end)

// @relation(US-114-AC1, scope=range_start)
test("every dry-run problem gets a fix in words (EN + DE); picklist gets a one-click fix", () => {
  const codes = [
    "unknown_object",
    "unknown_field",
    "read_only",
    "type_mismatch",
    "required_unmapped",
    "required_empty",
    "length",
    "duplicate_target",
  ];
  for (const code of codes) {
    const f = fixFor(
      { severity: "error", object: "contacts", field: "industry", source: "answers.timeline", code, message: "x" },
      "hubspot",
      [{ id: "timeline", label: "When do they plan to buy?" }],
    );
    assert.ok(f.en.length > 30 && f.de.length > 30, code);
    assert.doesNotMatch(f.en, /answers\.|contact\./, `${code}: no source paths in the words`);
  }
  const msg = 'industry: value(s) "Maschinenbau" not in picklist (MACHINERY, AUTOMOTIVE, CHEMICALS)';
  assert.deepEqual(parsePicklist(msg), {
    bad: ["Maschinenbau"],
    allowed: ["MACHINERY", "AUTOMOTIVE", "CHEMICALS"],
    truncated: false,
  });
  const pk = fixFor(
    {
      severity: "error",
      object: "contacts",
      field: "industry",
      code: "picklist_value",
      message: 'industry: value(s) "Automotive" not in picklist (MACHINERY, AUTOMOTIVE, CHEMICALS)',
    },
    "hubspot",
  );
  assert.equal(pk.en, 'HubSpot expects one of: MACHINERY, AUTOMOTIVE, CHEMICALS. Use "AUTOMOTIVE" for "Automotive"?');
  assert.deepEqual(pk.oneClick, {
    kind: "picklist_map",
    object: "contacts",
    field: "industry",
    from: "Automotive",
    to: "AUTOMOTIVE",
  });
  // only sure matches (case / accents / punctuation), never a guess across vocabularies
  assert.equal(closest("Maschinenbau", ["Machinery", "Automotive", "Chemicals"]), null);
  assert.equal(closest("< 3 months", ["Hot", "Warm", "Cold"]), null);
  assert.equal(closest("Société", ["SOCIETE", "Other"]), "SOCIETE");
  const trunc = fixFor(
    {
      severity: "error",
      object: "c",
      field: "f",
      code: "picklist_value",
      message: 'f: value(s) "x" not in picklist (a, b, c, d, e, f, g, h, ...)',
    },
    "salesforce",
  );
  assert.equal(trunc.oneClick, undefined, "no guess when the CRM list is cut");
});
// @relation(US-114-AC1, scope=range_end)

// @relation(US-118-AC1, US-116, scope=range_start)
test("the CRM deep link; sample results suggest a source and camera default", () => {
  assert.equal(
    recordUrl({ kind: "hubspot", account_id: "4711", instance_url: null }, "contacts", "901"),
    "https://app.hubspot.com/contacts/4711/record/0-1/901",
  );
  assert.equal(
    recordUrl(
      { kind: "salesforce", account_id: "00D", instance_url: "https://acme.my.salesforce.com" },
      "Lead",
      "00Q1",
    ),
    "https://acme.my.salesforce.com/lightning/r/Lead/00Q1/view",
  );
  assert.equal(
    recordUrl({ kind: "salesforce", account_id: null, instance_url: "javascript:alert(1)" }, "Lead", "1"),
    null,
  );
  assert.deepEqual(suggestion({ result: "id_only", id: "x" }), { kind: "id_only", cameraDefault: "card" });
  assert.deepEqual(suggestion({ result: "vcard", format: "vcard", fields: {} }), {
    kind: "vcard",
    cameraDefault: "badge",
  });
});
// @relation(US-118-AC1, US-116, scope=range_end)

// @relation(US-316-AC3, scope=range_start)
test("German headers: Name next to Vorname is the surname; prefixed headers; full name + first name", async () => {
  const { guessMapping, rowValues, splitName } = await import("./columns.ts");
  assert.deepEqual(
    guessMapping(["Vorname", "Name", "Firma", "Telefon geschäftlich", "E-Mail privat", "Namenszusatz"]),
    { lastName: "Name", firstName: "Vorname", email: "E-Mail privat", company: "Firma", phone: "Telefon geschäftlich" },
  );
  assert.deepEqual(
    guessMapping(["Name", "Firma"]),
    { fullName: "Name", company: "Firma" },
    "without a first-name column Name stays the full name",
  );
  const h = ["Vorname", "Kontakt"];
  assert.equal(
    rowValues(h, ["Anna", "Anna Becker"], { firstName: "Vorname", fullName: "Kontakt" }).contact.lastName,
    "Becker",
  );
  assert.deepEqual(splitName("Prof. Dr. Hans-Peter von Weizsäcker"), {
    firstName: "Hans-Peter",
    lastName: "von Weizsäcker",
  });
  assert.deepEqual(splitName("Dr. med. Anna Becker"), { firstName: "Anna", lastName: "Becker" });
});
// @relation(US-316-AC3, scope=range_end)

// @relation(US-316-AC1, scope=range_start)
test("Excel numbers, postcodes, scan times; formula triggers are removed on import", async () => {
  const { numberText, numberFormats } = await import("./parse.ts");
  const { rowValues, parseScanTime } = await import("./columns.ts");
  assert.equal(numberText("1.0023400000000001E+17", { kind: "plain" }), "100234000000000000");
  assert.equal(numberText("4935112345", undefined), "4935112345");
  assert.equal(numberText("1067", { kind: "pad", width: 5 }), "01067");
  assert.equal(numberText("46489.4270833333", { kind: "datetime" }), "2027-04-12 10:15");
  assert.equal(numberText("46489", { kind: "date" }), "2027-04-12");
  const f = numberFormats(
    '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="00000"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="164"/><xf numFmtId="14"/></cellXfs></styleSheet>',
  );
  assert.deepEqual(
    f.map((x) => x?.kind),
    ["plain", "pad", "date"],
  );
  assert.equal(parseScanTime("12.04.2027 10:15"), "2027-04-12T10:15:00.000Z");
  const v = rowValues(["N", "F", "PLZ", "Land", "B"], ["Becker", '=HYPERLINK("x")', "1067", "DE", "1,00234E+17"], {
    lastName: "N",
    company: "F",
    zip: "PLZ",
    country: "Land",
    badgeId: "B",
  });
  assert.deepEqual([v.contact.company, v.contact.zip, v.badgeShortened], ['HYPERLINK("x")', "01067", true]);
});
// @relation(US-316-AC1, scope=range_end)
