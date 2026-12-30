// @relation(REQ-F-021, scope=file)
// SPEC-08 step 4 validators: phone E.164 with country inference, email, names,
// job title / department, company legal forms, website and the email~website rule.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  inferCountry,
  normaliseCompany,
  normaliseEmail,
  normaliseModelCard,
  normalisePhone,
  normaliseWebsite,
  splitName,
  splitTitle,
  MxChecker,
} from "./index.ts";
import { modelCard } from "../testing.ts";

// @relation(REQ-F-021, scope=range_start)
test("phone: E.164 with country from context, OCR artefacts, labels and types", () => {
  assert.deepEqual(normalisePhone("Tel.: +49 (0) 511 123 45 67"), {
    e164: "+495111234567",
    type: "landline",
    country: "DE",
    valid: true,
  });
  assert.equal(normalisePhone("0151 2345 6789", "DE")!.e164, "+4915123456789");
  assert.equal(normalisePhone("0151 2345 6789", "DE")!.type, "mobile", "type from numbering plan");
  assert.equal(normalisePhone("Mobil 0l51 2345 678O", "DE")!.e164, "+4915123456780", "l->1, O->0");
  assert.equal(normalisePhone("0049 89 1234567")!.e164, "+49891234567", "00 prefix");
  assert.equal(normalisePhone("Fax +33 1 99 00 12 34")!.type, "fax");
  assert.equal(normalisePhone("02 1234 5678", "IT")!.e164, "+390212345678");
  assert.equal(normalisePhone("+48 22 123 45 67")!.country, "PL");
  assert.equal(normalisePhone("手机: 138 1234 5678", "CN")!.type, "mobile");
  assert.equal(normalisePhone("03-1234-5678", "JP")!.e164, "+81312345678");
  assert.equal(normalisePhone("＋８１ ３ １２３４ ５６７８")!.e164, "+81312345678", "fullwidth digits");
  assert.equal(normalisePhone("12345"), null, "too short");
  assert.equal(normalisePhone("+49 1"), null);
  assert.equal(normalisePhone("+49 00000 0", "DE")!.valid, false, "parsed but invalid: kept, flagged by the pipeline");
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("country inference order: printed name > zip prefix > phone > ccTLD > locale", () => {
  assert.deepEqual(inferCountry({ country: "Deutschland", emails: ["a@b.fr"] }), { cc: "DE", by: "name" });
  assert.deepEqual(inferCountry({ address: "D-30159 Hannover" }), { cc: "DE", by: "zip-prefix" });
  assert.deepEqual(inferCountry({ emails: ["m.rossi@azienda.it"] }), { cc: "IT", by: "tld" });
  assert.deepEqual(inferCountry({ website: "https://www.firma.co.uk" }), { cc: "GB", by: "tld" });
  assert.deepEqual(inferCountry({ locale: "pl-PL" }), { cc: "PL", by: "locale" });
  assert.deepEqual(inferCountry({ country: "日本" }), { cc: "JP", by: "name" });
  assert.deepEqual(inferCountry({ emails: ["x@example.com"] }), {});
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("email: OCR/obfuscation clean-up and syntax validation", () => {
  assert.deepEqual(normaliseEmail("E-Mail: Erika.Muster (at) Firma.example"), {
    value: "erika.muster@firma.example",
    valid: true,
  });
  assert.equal(normaliseEmail("info[at]beispiel[dot]example")!.value, "info@beispiel.example");
  assert.equal(normaliseEmail("j.dupont@société.fr")!.valid, true, "IDN domain");
  assert.equal(normaliseEmail("erika.muster@firma")!.valid, false);
  assert.equal(normaliseEmail("erika..muster@firma.example")!.valid, false);
  assert.equal(normaliseEmail("@firma.example")!.valid, false);
  assert.equal(normaliseEmail(""), null);
});
// @relation(REQ-F-021, scope=range_end)

test("MX check is cached per domain and unknown never fails", async () => {
  let n = 0;
  const mx = new MxChecker({
    resolve: async (d) => (
      n++,
      d === "ok.example"
        ? [{ exchange: "mx", priority: 1 }]
        : Promise.reject(Object.assign(new Error("x"), { code: "ENOTFOUND" }))
    ),
  });
  assert.equal(await mx.check("a@ok.example"), "ok");
  assert.equal(await mx.check("b@ok.example"), "ok");
  assert.equal(n, 1, "cached");
  assert.equal(await mx.check("a@none.example"), "none");
  const slow = new MxChecker({ timeoutMs: 5, resolve: () => new Promise(() => {}) });
  assert.equal(await slow.check("a@slow.example"), "unknown");
});

// @relation(REQ-F-021, scope=range_start)
test("names: honorifics, particles, comma form, all-caps family names, CJK order", () => {
  assert.deepEqual(splitName("Prof. Dr.-Ing. Hans-Peter Müller"), {
    honorific: "Prof. Dr.-Ing.",
    givenName: "Hans-Peter",
    familyName: "Müller",
  });
  assert.deepEqual(splitName("Dipl.-Ing. Anna von der Heide"), {
    honorific: "Dipl.-Ing.",
    givenName: "Anna",
    familyName: "von der Heide",
  });
  assert.deepEqual(splitName("Müller, Hans"), { familyName: "Müller", givenName: "Hans" });
  assert.deepEqual(splitName("Jean-Luc DUPONT"), { givenName: "Jean-Luc", familyName: "Dupont" });
  assert.deepEqual(splitName("ROSSI Maria"), { givenName: "Maria", familyName: "Rossi" });
  assert.deepEqual(splitName("dott. Giulia Bianchi"), {
    honorific: "dott.",
    givenName: "Giulia",
    familyName: "Bianchi",
  });
  assert.deepEqual(splitName("mgr inż. Piotr Nowak"), {
    honorific: "mgr inż.",
    givenName: "Piotr",
    familyName: "Nowak",
  });
  assert.deepEqual(splitName("Jane Smith, MBA"), { givenName: "Jane", familyName: "Smith" });
  assert.deepEqual(splitName("田中 太郎"), { familyName: "田中", givenName: "太郎" });
  assert.deepEqual(splitName("王小明"), { familyName: "王", givenName: "小明" });
  assert.deepEqual(splitName("欧阳娜娜"), { familyName: "欧阳", givenName: "娜娜" });
  assert.deepEqual(
    splitName("M. Schmidt"),
    { givenName: "M.", familyName: "Schmidt" },
    "an initial is not an honorific",
  );
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("job title and department", () => {
  assert.deepEqual(splitTitle("Leiter Einkauf | Abteilung Beschaffung"), {
    jobTitle: "Leiter Einkauf",
    department: "Abteilung Beschaffung",
  });
  assert.deepEqual(splitTitle("Key Account Manager, Automotive Division"), {
    jobTitle: "Key Account Manager",
    department: "Automotive Division",
  });
  assert.deepEqual(splitTitle("営業部 部長"), { jobTitle: "部長", department: "営業部" });
  assert.deepEqual(
    splitTitle("Head of Sales, EMEA"),
    { jobTitle: "Head of Sales, EMEA" },
    "no department keyword: unchanged",
  );
  assert.deepEqual(splitTitle("CEO", "Vorstand"), { jobTitle: "CEO", department: "Vorstand" });
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("company legal forms: canonical spelling per country", () => {
  const n = (s: string) => normaliseCompany(s)!;
  assert.equal(n("Muster Maschinenbau Gmbh").name, "Muster Maschinenbau GmbH");
  assert.equal(n("Muster Maschinenbau G.m.b.H.").legalForm!.form, "GmbH");
  assert.equal(n("Holzbau Schmidt GmbH & Co. KG").legalForm!.form, "GmbH & Co. KG");
  assert.equal(n("Klein UG (haftungsbeschraenkt)").name, "Klein UG (haftungsbeschränkt)");
  assert.equal(n("Rossi Meccanica SPA").name, "Rossi Meccanica S.p.A.");
  assert.equal(n("Bianchi Srl").name, "Bianchi S.r.l.");
  assert.equal(n("Nowak Technika Sp. z o.o.").name, "Nowak Technika sp. z o.o.");
  assert.equal(n("Dupont Industrie SAS").legalForm!.countries[0], "FR");
  assert.equal(n("Dupont S.A.").legalForm!.form, "S.A.");
  assert.equal(n("Azur Électronique SARL").name, "Azur Électronique SARL", "French SARL is not the Swiss Sàrl");
  assert.equal(n("Léman Conseil Sàrl").legalForm!.countries[0], "CH");
  assert.equal(n("Acme Widgets Ltd").name, "Acme Widgets Ltd.");
  assert.equal(n("华为技术有限公司").legalForm!.form, "有限公司");
  assert.equal(n("株式会社サンプル").name, "株式会社サンプル");
  assert.equal(n("サンプル（株）").name, "サンプル株式会社");
  assert.equal(n("Siemens").legalForm, undefined);
  assert.equal(n("AG").legalForm, undefined, "a bare legal form is not a company");
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("website normalisation", () => {
  assert.equal(normaliseWebsite("www.Firma.example/"), "https://www.firma.example");
  assert.equal(normaliseWebsite("Web: firma.example/kontakt"), "https://firma.example/kontakt");
  assert.equal(normaliseWebsite("not a url"), null);
  assert.equal(normaliseWebsite("localhost"), null);
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("normaliseModelCard: E.164 by inferred country, legal form, review issues, email~website rule", () => {
  const card = modelCard({
    fields: {
      given_name: "Erika",
      family_name: "MUSTERMANN",
      company: "Muster Gmbh",
      job_title: "Leiterin Einkauf",
      postal_code: "D-30159",
      city: "Hannover",
      website: "www.other-domain.example",
    },
    emails: ["erika@muster.example"],
    phones: [
      { value: "0511 1234567", type: "landline" },
      { value: "0151 23456789", type: "mobile" },
    ],
  });
  const n = normaliseModelCard(card, { hadImage: true });
  assert.equal(n.values.lastName!.value, "Mustermann");
  assert.equal(n.values.company!.value, "Muster GmbH");
  assert.equal(n.values.legalForm!.value, "GmbH");
  assert.equal(n.values.zip!.value, "30159");
  assert.equal(n.values.country!.value, "Germany");
  assert.equal(n.values.phone!.value, "+495111234567");
  assert.equal(n.values.mobile!.value, "+4915123456789");
  assert.ok(n.values.email!.issues.includes("email_website_mismatch"));
  assert.ok(n.values.email!.confidence <= 0.9);
});
// @relation(REQ-F-021, scope=range_end)

// @relation(REQ-F-021, scope=range_start)
test("evidence must occur in the OCR text, else the value is inferred and capped", () => {
  const card = modelCard({
    fields: { given_name: "Erika", family_name: "Mustermann", company: "Muster GmbH", city: "Hannover" },
  });
  const ocr = "Erika Mustermsnn\nMuster GmbH"; // OCR typo in the name; city missing
  const withImage = normaliseModelCard(card, { ocrText: ocr, hadImage: true });
  assert.equal(withImage.values.lastName!.inferred, false, "fuzzy match tolerates OCR noise");
  assert.equal(withImage.values.city!.inferred, true);
  assert.equal(withImage.values.city!.confidence, 0.8);
  const textOnly = normaliseModelCard(card, { ocrText: ocr, hadImage: false });
  assert.equal(textOnly.values.city!.confidence, 0.5, "text-only: a value not in the text is a guess");
});
// @relation(REQ-F-021, scope=range_end)
