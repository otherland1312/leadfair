// Company legal-form normaliser (SPEC-08 step 4). Recognises printed variants ("Gmbh", "G.m.b.H.",
// "SPA", "Sp. z o.o.", "S.R.L.", "株式会社") and rewrites them to the canonical spelling, keeping
// the position (Japanese 株式会社 may be a prefix). Returns the legal form separately as well.

export interface LegalForm {
  /** canonical spelling */
  form: string;
  /** country codes where the form is used (hint for country inference) */
  countries: string[];
}

interface FormRule extends LegalForm {
  /** matches the form as a suffix (or prefix for `prefix: true`), case-insensitive variants */
  re: RegExp;
  prefix?: boolean;
}

// Word-boundary helper for Latin forms: the form must stand alone at the end of the name.
const end = (src: string) => new RegExp(`(?:^|[\\s,])(${src})\\s*$`, "iu");
const D = "\\.?\\s?"; // optional dot and space between letters: G.m.b.H., S. p. A.

// Longest/most specific first.
const RULES: FormRule[] = [
  { form: "GmbH & Co. KGaA", countries: ["DE"], re: end(`G${D}m${D}b${D}H${D}\\s*(?:&|und)\\s*Co${D}\\s*KGaA`) },
  {
    form: "GmbH & Co. KG",
    countries: ["DE", "AT"],
    re: end(`G${D}m${D}b${D}H${D}\\s*(?:&|und|\\+)\\s*Co${D}\\s*K${D}G\\.?`),
  },
  { form: "AG & Co. KG", countries: ["DE"], re: end(`AG\\s*&\\s*Co${D}\\s*KG`) },
  { form: "UG (haftungsbeschränkt)", countries: ["DE"], re: end(`UG\\s*\\(\\s*haftungsbeschr(?:ä|ae|a)nkt\\s*\\)`) },
  { form: "gGmbH", countries: ["DE"], re: end(`gGmbH`) },
  { form: "GmbH", countries: ["DE", "AT", "CH"], re: end(`G${D}m${D}b${D}H\\.?`) },
  { form: "KGaA", countries: ["DE"], re: end(`KGaA`) },
  { form: "e.K.", countries: ["DE"], re: end(`e${D}K(?:fm|fr)?\\.?`) },
  { form: "e.V.", countries: ["DE"], re: end(`e${D}V\\.?`) },
  { form: "OHG", countries: ["DE"], re: end(`oHG|OHG`) },
  { form: "KG", countries: ["DE", "AT"], re: end(`K${D}G\\.?`) },
  { form: "SE", countries: ["DE", "FR", "IT", "PL", "AT", "NL"], re: end(`S${D}E\\.?`) },
  { form: "AG", countries: ["DE", "AT", "CH"], re: end(`A${D}G\\.?`) },
  { form: "S.a.s.", countries: ["IT"], re: end(`S\\.a\\.s\\.?`) },
  // France
  { form: "SASU", countries: ["FR"], re: end(`S${D}A${D}S${D}U\\.?`) },
  { form: "SAS", countries: ["FR"], re: end(`S${D}A${D}S\\.?`) },
  { form: "SARL", countries: ["FR"], re: end(`S${D}A${D}R${D}L\\.?`) },
  // Swiss Sàrl only with the accent or in mixed case; "SARL" is the French form above.
  { form: "Sàrl", countries: ["CH"], re: new RegExp(`(?:^|[\\s,])(S(?:à|À)rl|SÀRL|Sarl)\\s*$`, "u") },
  { form: "EURL", countries: ["FR"], re: end(`E${D}U${D}R${D}L\\.?`) },
  { form: "SNC", countries: ["FR", "IT"], re: end(`S${D}N${D}C\\.?`) },
  // Italy
  { form: "S.p.A.", countries: ["IT"], re: end(`S${D}p${D}A\\.?`) },
  { form: "S.r.l.s.", countries: ["IT"], re: end(`S${D}r${D}l${D}s\\.?`) },
  { form: "S.r.l.", countries: ["IT"], re: end(`S${D}r${D}l\\.?`) },
  // Poland
  { form: "sp. z o.o.", countries: ["PL"], re: end(`sp${D}\\s*z\\s*o${D}o\\.?`) },
  { form: "sp.k.", countries: ["PL"], re: end(`sp${D}k\\.?`) },
  { form: "sp.j.", countries: ["PL"], re: end(`sp${D}j\\.?`) },
  { form: "S.A.", countries: ["PL", "FR", "ES", "CH", "BE"], re: end(`S${D}A\\.?`) },
  // UK / US / NL / ES
  { form: "PLC", countries: ["GB"], re: end(`p${D}l${D}c\\.?`) },
  { form: "LLP", countries: ["GB", "US"], re: end(`LLP`) },
  { form: "Ltd.", countries: ["GB"], re: end(`Ltd\\.?`) },
  { form: "Limited", countries: ["GB"], re: end(`Limited`) },
  { form: "LLC", countries: ["US"], re: end(`L${D}L${D}C\\.?`) },
  { form: "Inc.", countries: ["US"], re: end(`Inc\\.?`) },
  { form: "Corp.", countries: ["US"], re: end(`Corp\\.?`) },
  { form: "Corporation", countries: ["US"], re: end(`Corporation`) },
  { form: "B.V.", countries: ["NL", "BE"], re: end(`B${D}V\\.?`) },
  { form: "N.V.", countries: ["NL", "BE"], re: end(`N${D}V\\.?`) },
  { form: "S.L.", countries: ["ES"], re: end(`S${D}L\\.?`) },
  // China / Japan (no word boundaries in CJK)
  { form: "股份有限公司", countries: ["CN"], re: /(股份有限公司)\s*$/u },
  { form: "有限责任公司", countries: ["CN"], re: /(有限责任公司|有限責任公司)\s*$/u },
  { form: "有限公司", countries: ["CN"], re: /(有限公司)\s*$/u },
  { form: "株式会社", countries: ["JP"], re: /(株式会社|\(株\)|（株）)\s*$/u },
  { form: "株式会社", countries: ["JP"], re: /^\s*(株式会社|\(株\)|（株）)/u, prefix: true },
  { form: "有限会社", countries: ["JP"], re: /(有限会社)\s*$/u },
  { form: "合同会社", countries: ["JP"], re: /(合同会社)\s*$/u },
];

export interface NormalisedCompany {
  /** official name with the canonical legal form */
  name: string;
  /** name without the legal form */
  base: string;
  legalForm?: LegalForm;
}

export function normaliseCompany(raw: string | null | undefined): NormalisedCompany | null {
  if (!raw) return null;
  const name = raw.normalize("NFC").replace(/\s+/g, " ").trim().replace(/[,;]$/, "");
  if (!name) return null;
  for (const r of RULES) {
    const m = r.re.exec(name);
    if (!m) continue;
    const form = { form: r.form, countries: r.countries };
    if (r.prefix) {
      const base = name.slice(m[0].length).trim();
      if (!base) continue;
      return { name: `${r.form}${base}`, base, legalForm: form };
    }
    const base = name
      .slice(0, m.index + m[0].indexOf(m[1]!))
      .replace(/[\s,]+$/, "")
      .trim();
    if (!base) continue; // the whole string is the form ("AG"): not a company name
    const sep = /[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}]$/u.test(base) ? "" : " ";
    return { name: `${base}${sep}${r.form}`, base, legalForm: form };
  }
  return { name, base: name };
}
