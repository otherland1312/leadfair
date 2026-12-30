// @relation(REQ-F-061, TST-030, REQ-NF-066, scope=file)
// Entity resolution (SPEC-11, ADR-011): normalisers, phonetic codes, score properties, bands, and
// an eval on a SYNTHETIC labelled pair set. The synthetic set checks the
// pipeline and guards regressions; it does not replace the real labelled set (>= 1,000 pairs with
// provenance), which is still open.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as er from "./er.ts";
import {
  band,
  blockingKeys,
  domainOf,
  e164,
  explain,
  koelner,
  metaphone,
  normCompany,
  normEmailCanonical,
  normName,
  orgDomain,
  scoreOrg,
  scorePerson,
  type PersonKeys,
} from "./er.ts";

test("normalisers: names, companies, e-mail, domains, phone numbers", () => {
  assert.equal(normName("Dr. Jürgen  Müller"), "juergen mueller");
  assert.equal(normName("Mueller"), normName("Müller"));
  assert.equal(normCompany("ACME Antriebe GmbH & Co. KG"), "acme antriebe");
  assert.equal(normCompany("Acme Antriebe AG"), normCompany("acme antriebe"));
  assert.equal(normEmailCanonical(" Erika.Muster+messe@GoogleMail.com "), "erikamuster@gmail.com");
  assert.equal(
    normEmailCanonical("erika.muster+x@acme.example"),
    "erika.muster+x@acme.example",
    "corporate addresses keep dots and tags",
  );
  assert.equal(domainOf("https://www.acme.example/kontakt"), "acme.example");
  assert.equal(orgDomain({ email: "x@gmail.com" }), "", "consumer domains are no organization evidence");
  assert.equal(orgDomain({ email: "x@acme.example" }), "acme.example");
  assert.equal(e164("0511 / 123 45-6"), "+49511123456");
  assert.equal(e164("+49 (0) 511 123456"), "+49511123456");
  assert.equal(e164("0049 511 123456"), "+49511123456");
  assert.equal(e164("12"), "");
});

test("Kölner Phonetik and Metaphone codes", () => {
  assert.equal(koelner("Müller-Lüdenscheidt"), "65752682");
  assert.equal(koelner("Meier"), koelner("Mayer"));
  assert.equal(koelner("Schmidt"), koelner("Schmitt"));
  assert.equal(koelner("Wikipedia"), "3412");
  assert.equal(metaphone("Philips"), "FLPS");
  assert.equal(metaphone("Knight"), metaphone("Nite"));
  assert.equal(metaphone("Smith"), metaphone("Smyth"));
});

const P = (o: PersonKeys) => o;
// @relation(REQ-F-061, scope=range_start)
test("bands: e-mail is an anchor; name + company exact is an anchor; name alone is review", () => {
  const a = P({ firstName: "Erika", lastName: "Mustermann", company: "Acme GmbH", email: "erika@acme.example" });
  assert.equal(band(scorePerson(a, P({ email: "ERIKA@acme.example" }))), "auto");
  assert.equal(band(scorePerson(a, P({ firstName: "Erika", lastName: "Mustermann", company: "ACME" }))), "auto");
  assert.equal(
    band(scorePerson(a, P({ firstName: "Erika", lastName: "Mustermann" }))),
    "review",
    "no organization evidence: never auto",
  );
  assert.equal(
    band(
      scorePerson(a, P({ firstName: "Erika", lastName: "Mustermann", company: "Other AG", email: "e@other.example" })),
    ),
    "new",
    "namesake elsewhere",
  );
  assert.equal(
    band(scorePerson(a, P({ firstName: "Erica", lastName: "Musterman", company: "Acme" }))),
    "review",
    "typos at the same company",
  );
  assert.equal(
    band(
      scorePerson(
        P({ firstName: "Bob", lastName: "Smith", company: "Acme" }),
        P({ firstName: "Robert", lastName: "Smith", company: "Acme" }),
      ),
    ),
    "auto",
    "nickname",
  );
  assert.equal(
    band(
      scorePerson(
        P({ firstName: "Anna", lastName: "Weber", company: "Acme" }),
        P({ firstName: "Tobias", lastName: "Weber", company: "Acme" }),
      ),
    ),
    "new",
    "colleagues with the same surname",
  );
  assert.equal(
    band(scorePerson(P({ lastName: "X", phone: "0511 123456" }), P({ lastName: "X", mobile: "+49 511 123456" }))),
    "auto",
    "phone anchor across phone/mobile",
  );
});
// @relation(REQ-F-061, scope=range_end)

test("explained scores: every non-missing field has a contribution", () => {
  const s = scorePerson(
    P({ firstName: "Jürgen", lastName: "Meier", company: "Acme", email: "j@acme.example" }),
    P({ firstName: "Juergen", lastName: "Mayer", company: "Acme AG" }),
  );
  const by = Object.fromEntries(s.contributions.map((c) => [c.field, c.level]));
  assert.deepEqual(by, {
    email: "missing",
    lastName: "phonetic",
    firstName: "exact",
    organization: "exact",
    phone: "missing",
    city: "missing",
  });
  assert.match(explain(s), /lastName=phonetic\(\+3\.6\)/);
});

test("SPEC-11 property: scoring is symmetric", () => {
  const rnd = prng(3);
  for (let i = 0; i < 500; i++) {
    const a = randomPerson(rnd);
    const b = rnd() < 0.5 ? perturb(a, rnd) : randomPerson(rnd);
    assert.deepEqual(scorePerson(a, b).score, scorePerson(b, a).score);
    assert.deepEqual(
      scoreOrg({ name: a.company, website: a.website }, { name: b.company, website: b.website }).score,
      scoreOrg({ name: b.company, website: b.website }, { name: a.company, website: a.website }).score,
    );
  }
});

test("organizations: a domain, or exact name + city, links; a bare name is a review; a different domain is not auto", () => {
  assert.equal(band(scoreOrg({ name: "Acme Antriebe GmbH" }, { name: "ACME Antriebe" })), "review");
  assert.equal(
    band(scoreOrg({ name: "Acme Antriebe GmbH", city: "Hannover" }, { name: "ACME Antriebe", city: "Hannover" })),
    "auto",
  );
  assert.equal(
    band(
      scoreOrg(
        { name: "IBM", domain: "ibm.example" },
        { name: "International Business Machines", domain: "ibm.example" },
      ),
    ),
    "review",
  );
  assert.equal(band(scoreOrg({ name: "Acme", domain: "acme.example" }, { name: "Acme", domain: "acme.test" })), "new");
});

test("blocking keys catch typos and spelling variants of the same person", () => {
  const a = blockingKeys({ firstName: "Jürgen", lastName: "Meier", company: "Acme GmbH" });
  const b = blockingKeys({ firstName: "Juergen", lastName: "Mayer", company: "ACME" });
  assert.ok(
    a.some((k) => b.includes(k)),
    `${a} / ${b}`,
  );
});

// @relation(TST-030, scope=range_start)
// ---------------------------------------------------------------- synthetic eval
function prng(seed: number) {
  return () => ((seed = (seed * 1664525 + 1013904223) >>> 0), seed / 2 ** 32);
}
// @relation(TST-030, scope=range_end)
const pick = <T>(r: () => number, a: readonly T[]) => a[Math.floor(r() * a.length)]!;
const FIRST = [
  "Anna",
  "Erika",
  "Jürgen",
  "Thomas",
  "Michael",
  "Stefan",
  "Katharina",
  "Sophie",
  "Lukas",
  "Felix",
  "Maria",
  "Robert",
  "Christian",
  "Sabine",
  "Andreas",
  "Petra",
  "Ömer",
  "Ayşe",
  "Jan",
  "Laura",
];
const LAST = [
  "Müller",
  "Schmidt",
  "Schneider",
  "Fischer",
  "Weber",
  "Meyer",
  "Wagner",
  "Becker",
  "Schulz",
  "Hoffmann",
  "Koch",
  "Richter",
  "Klein",
  "Wolf",
  "Neumann",
  "Schwarz",
  "Zimmermann",
  "Braun",
  "Krüger",
  "Hofmann",
  "Yılmaz",
  "Kaya",
  "Nowak",
  "Lange",
  "Krause",
];
const CO = [
  "Acme Antriebe",
  "Nordlicht Robotik",
  "Weserbogen Systems",
  "Elbtal Sensorik",
  "Harz Automation",
  "Leine Logistik",
  "Deister Hydraulik",
  "Solling Software",
  "Ith Industrietechnik",
  "Brocken Maschinenbau",
  "Heide Elektronik",
  "Marsch Energie",
];
const FORMS = ["GmbH", "AG", "GmbH & Co. KG", "SE", ""];
function randomPerson(r: () => number): PersonKeys {
  const first = pick(r, FIRST);
  const last = pick(r, LAST);
  const co = pick(r, CO);
  const dom = `${co.split(" ")[0]!.toLowerCase()}.de`;
  return {
    firstName: first,
    lastName: last,
    company: `${co} ${pick(r, FORMS)}`.trim(),
    email: r() < 0.85 ? `${normName(first).replace(/ /g, "")}.${normName(last)}@${dom}` : undefined,
    phone: r() < 0.5 ? `0511 ${Math.floor(100000 + r() * 899999)}` : undefined,
    city: pick(r, ["Hannover", "Hamburg", "Bremen", "Berlin"]),
  };
}
const typo = (s: string, r: () => number) => {
  const i = 1 + Math.floor(r() * (s.length - 2));
  return s.slice(0, i) + s[i + 1] + s[i] + s.slice(i + 2);
};
function perturb(p: PersonKeys, r: () => number): PersonKeys {
  const q: PersonKeys = { ...p };
  const k = r();
  if (k < 0.15) q.lastName = typo(p.lastName!, r);
  else if (k < 0.25) q.lastName = p.lastName!.replace(/ü/g, "ue").replace(/ö/g, "oe").replace(/ä/g, "ae");
  else if (k < 0.32) q.lastName = p.lastName!.replace(/[üöä]/g, (c) => ({ ü: "u", ö: "o", ä: "a" })[c]!);
  else if (k < 0.4) q.company = `${p.company!.split(" ").slice(0, 2).join(" ")} ${pick(r, FORMS)}`.trim();
  else if (k < 0.48) q.email = p.email?.toUpperCase();
  else if (k < 0.56)
    q.firstName = p.firstName === "Robert" ? "Bob" : p.firstName === "Katharina" ? "Kathi" : p.firstName![0] + ".";
  else if (k < 0.66) q.email = undefined;
  else if (k < 0.72) q.phone = p.phone ? e164(p.phone) : undefined;
  else if (k < 0.8) q.company = p.company!.toUpperCase();
  // otherwise: identical apart from case/whitespace
  if (r() < 0.3) q.city = undefined;
  if (r() < 0.2) q.email = undefined;
  return q;
}
function hardNegative(p: PersonKeys, r: () => number): PersonKeys {
  const k = r();
  const other = randomPerson(r);
  if (k < 0.3)
    return {
      ...other,
      company: p.company,
      email: other.email?.replace(/@.*/, `@${p.email?.split("@")[1] ?? "acme.example"}`),
    }; // colleague
  if (k < 0.5)
    return {
      ...other,
      lastName: p.lastName,
      company: p.company,
      firstName: other.firstName === p.firstName ? "Zoe" : other.firstName,
      email: undefined,
    }; // same surname, same company
  if (k < 0.75) return { ...other, firstName: p.firstName, lastName: p.lastName }; // namesake elsewhere
  return other;
}

// @relation(TST-030, REQ-F-061, scope=range_start)
test("synthetic labelled pairs: precision and recall, reasons on every match", (t) => {
  const r = prng(20261127);
  const pairs: { a: PersonKeys; b: PersonKeys; same: boolean }[] = [];
  for (let i = 0; i < 1200; i++) {
    const a = randomPerson(r);
    if (r() < 0.5) pairs.push({ a, b: perturb(a, r), same: true });
    else pairs.push({ a, b: hardNegative(a, r), same: false });
  }
  let tpAuto = 0,
    fpAuto = 0,
    tpMatch = 0,
    fpMatch = 0,
    pos = 0;
  for (const p of pairs) {
    const s = scorePerson(p.a, p.b);
    const bd = band(s);
    if (p.same) pos++;
    if (bd === "auto") p.same ? tpAuto++ : fpAuto++;
    if (bd !== "new") {
      p.same ? tpMatch++ : fpMatch++;
      assert.ok(
        s.contributions.some((c) => c.level !== "missing" && c.weight > 0),
        "every match lists its reasons",
      );
    }
  }
  // P/R are measured on the automatic action (auto-link); the review band is "suggest".
  const pAuto = tpAuto / (tpAuto + fpAuto);
  const rAuto = tpAuto / pos;
  const pSuggest = tpMatch / (tpMatch + fpMatch);
  const rSuggest = tpMatch / pos;
  t.diagnostic(
    JSON.stringify({
      pairs: pairs.length,
      positives: pos,
      autoLinkPrecision: +pAuto.toFixed(3),
      autoLinkRecall: +rAuto.toFixed(3),
      linkOrSuggestPrecision: +pSuggest.toFixed(3),
      linkOrSuggestRecall: +rSuggest.toFixed(3),
    }),
  );
  assert.ok(pairs.length >= 1000);
  assert.ok(pAuto >= 0.98, `auto-link precision ${pAuto} (>= 0.95, SPEC-11 target >= 0.98)`);
  assert.ok(rAuto >= 0.9, `auto-link recall ${rAuto} (>= 0.90)`);
  assert.ok(rSuggest >= 0.97, `link-or-suggest recall ${rSuggest}: true duplicates rarely go unnoticed`);
  assert.ok(pSuggest >= 0.85, `link-or-suggest precision ${pSuggest}: the review queue is not flooded`);
});
// @relation(TST-030, REQ-F-061, scope=range_end)

test("CRM value helpers: website host, company search token, timestamps", () => {
  assert.equal(er.websiteHost("https://www.Example.COM/path?x"), "example.com");
  assert.equal(er.websiteHost("HTTP://WWW.Example.com:8080/x"), "example.com");
  assert.equal(er.websiteHost(null), null);
  assert.equal(er.companyNameToken("& Co. Müller GmbH"), "Müller", "the significant token, not a legal form");
  assert.equal(er.companyNameToken("  Kessler-Antriebe"), "Antriebe");
  assert.equal(er.companyNameToken("Dr. Oetker"), "Oetker");
  assert.equal(er.companyNameToken("The Boston Consulting Group"), "Boston");
  assert.equal(er.companyNameToken("Deutsche Bahn AG"), "Bahn");
  assert.equal(er.isoTime("2026-11-20"), "2026-11-20T00:00:00.000Z");
  assert.equal(er.isoTime("1767225600000"), "2026-01-01T00:00:00.000Z");
  assert.equal(er.isoTime(""), null);
  assert.equal(er.isoTime("not a date"), null);
});
