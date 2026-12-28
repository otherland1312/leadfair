// Country inference for phone parsing and the `country` field (SPEC-08 step 4).
// Evidence order: explicit country text > international phone prefix > email/website ccTLD >
// postal-code pattern > locale region. Only countries in COUNTRIES are inferred; others stay null.
import type { CountryCode } from "libphonenumber-js/max";

interface CountryInfo {
  /** English name written to ContactFields.country */
  en: string;
  /** names and abbreviations as printed on cards (lowercase), several languages */
  names: string[];
  tld?: string;
  /** postal code pattern as printed next to the city (helps when nothing else says the country) */
  zip?: RegExp;
}

export const COUNTRIES: Partial<Record<CountryCode, CountryInfo>> = {
  DE: {
    en: "Germany",
    names: [
      "germany",
      "deutschland",
      "allemagne",
      "germania",
      "niemcy",
      "alemania",
      "duitsland",
      "德国",
      "德國",
      "ドイツ",
    ],
    tld: "de",
    zip: /\b(?:D-)?\d{5}\b/,
  },
  AT: {
    en: "Austria",
    names: ["austria", "österreich", "oesterreich", "autriche", "austria", "austria", "奥地利", "オーストリア"],
    tld: "at",
    zip: /\b(?:A-)?\d{4}\b/,
  },
  CH: {
    en: "Switzerland",
    names: ["switzerland", "schweiz", "suisse", "svizzera", "szwajcaria", "瑞士", "スイス", "ch"],
    tld: "ch",
    zip: /\bCH-\d{4}\b/,
  },
  FR: {
    en: "France",
    names: ["france", "frankreich", "francia", "francja", "法国", "法國", "フランス"],
    tld: "fr",
    zip: /\b(?:F-)?\d{5}\b/,
  },
  IT: {
    en: "Italy",
    names: ["italy", "italien", "italie", "italia", "włochy", "wlochy", "意大利", "イタリア"],
    tld: "it",
    zip: /\b(?:I-)?\d{5}\b/,
  },
  PL: {
    en: "Poland",
    names: ["poland", "polen", "pologne", "polonia", "polska", "波兰", "波蘭", "ポーランド", "pl"],
    tld: "pl",
    zip: /\b\d{2}-\d{3}\b/,
  },
  GB: {
    en: "United Kingdom",
    names: [
      "united kingdom",
      "uk",
      "u.k.",
      "great britain",
      "england",
      "scotland",
      "wales",
      "vereinigtes königreich",
      "großbritannien",
      "royaume-uni",
      "regno unito",
      "wielka brytania",
      "英国",
      "英國",
      "イギリス",
      "gb",
    ],
    tld: "uk",
    zip: /\b[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}\b/,
  },
  US: {
    en: "United States",
    names: [
      "united states",
      "usa",
      "u.s.a.",
      "us",
      "vereinigte staaten",
      "états-unis",
      "etats-unis",
      "stati uniti",
      "stany zjednoczone",
      "美国",
      "美國",
      "アメリカ",
      "アメリカ合衆国",
    ],
    tld: "us",
    zip: /\b[A-Z]{2} \d{5}(?:-\d{4})?\b/,
  },
  NL: {
    en: "Netherlands",
    names: ["netherlands", "niederlande", "pays-bas", "paesi bassi", "holandia", "nederland", "荷兰", "オランダ", "nl"],
    tld: "nl",
    zip: /\b\d{4} ?[A-Z]{2}\b/,
  },
  BE: {
    en: "Belgium",
    names: ["belgium", "belgien", "belgique", "belgio", "belgia", "belgië", "比利时", "ベルギー"],
    tld: "be",
  },
  ES: {
    en: "Spain",
    names: ["spain", "spanien", "espagne", "spagna", "hiszpania", "españa", "西班牙", "スペイン"],
    tld: "es",
  },
  CZ: {
    en: "Czech Republic",
    names: [
      "czech republic",
      "czechia",
      "tschechien",
      "république tchèque",
      "repubblica ceca",
      "czechy",
      "česko",
      "捷克",
      "チェコ",
      "cz",
    ],
    tld: "cz",
    zip: /\b\d{3} \d{2}\b/,
  },
  DK: {
    en: "Denmark",
    names: ["denmark", "dänemark", "danemark", "danimarca", "dania", "danmark", "丹麦", "デンマーク", "dk"],
    tld: "dk",
  },
  SE: {
    en: "Sweden",
    names: ["sweden", "schweden", "suède", "svezia", "szwecja", "sverige", "瑞典", "スウェーデン"],
    tld: "se",
  },
  CN: {
    en: "China",
    names: [
      "china",
      "chine",
      "cina",
      "chiny",
      "中国",
      "中國",
      "中华人民共和国",
      "中国大陆",
      "中国 china",
      "p.r. china",
      "pr china",
      "prc",
      "cn",
    ],
    tld: "cn",
    zip: /\b\d{6}\b/,
  },
  JP: {
    en: "Japan",
    names: ["japan", "japon", "giappone", "japonia", "日本", "日本国", "jp"],
    tld: "jp",
    zip: /〒\s?\d{3}-\d{4}|\b\d{3}-\d{4}\b/,
  },
  KR: {
    en: "South Korea",
    names: [
      "south korea",
      "korea",
      "südkorea",
      "corée du sud",
      "corea del sud",
      "korea południowa",
      "韩国",
      "韓国",
      "kr",
    ],
    tld: "kr",
  },
};

const BY_TLD = new Map(Object.entries(COUNTRIES).flatMap(([cc, i]) => (i!.tld ? [[i!.tld, cc as CountryCode]] : [])));
BY_TLD.set("co.uk", "GB");

const strip = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFC")
    .replace(/[\s.()]+$/g, "")
    .replace(/^[\s.(]+/g, "")
    .trim();

/** Country from a printed country name ("Deutschland", "Allemagne", "日本"). Single letters only as `D-12345`-style prefixes elsewhere. */
export function countryFromName(raw: string | null | undefined): CountryCode | undefined {
  if (!raw) return undefined;
  const s = strip(raw);
  if (!s) return undefined;
  for (const [cc, info] of Object.entries(COUNTRIES)) {
    if (info!.names.includes(s)) return cc as CountryCode;
  }
  // ISO alpha-2 as printed ("DE", "PL")
  const up = raw.trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(up) && up in COUNTRIES) return up as CountryCode;
  return undefined;
}

/** "D-30159 Hannover", "F-75008", "CH-8001", "A-1010", "I-20121", "PL-00-950" */
export function countryFromZipPrefix(raw: string | null | undefined): CountryCode | undefined {
  // Only at the start of a postal code or city line ("D-30159 Hannover"): "Building A-3" or
  // "Halle B-12" in a street must never set a country.
  const m = /^\s*(D|A|CH|F|I|PL|NL|B|E|CZ|DK|S)-\s?\d{2,5}\b/.exec(raw ?? "");
  if (!m) return undefined;
  const map: Record<string, CountryCode> = {
    D: "DE",
    A: "AT",
    CH: "CH",
    F: "FR",
    I: "IT",
    PL: "PL",
    NL: "NL",
    B: "BE",
    E: "ES",
    CZ: "CZ",
    DK: "DK",
    S: "SE",
  };
  return map[m[1]!];
}

export function countryFromDomain(hostOrEmail: string | null | undefined): CountryCode | undefined {
  if (!hostOrEmail) return undefined;
  const host = hostOrEmail
    .toLowerCase()
    .replace(/^.*@/, "")
    .replace(/^https?:\/\//, "")
    .split(/[/:?#]/)[0]!;
  const labels = host.split(".").filter(Boolean);
  if (labels.length < 2) return undefined;
  const two = labels.slice(-2).join(".");
  return BY_TLD.get(two) ?? BY_TLD.get(labels.at(-1)!);
}

export function countryFromLocale(locale: string | null | undefined): CountryCode | undefined {
  const m = /^[a-z]{2,3}[-_]([A-Z]{2})\b/i.exec(locale ?? "");
  const cc = m?.[1]?.toUpperCase();
  return cc && cc in COUNTRIES ? (cc as CountryCode) : undefined;
}

export const countryName = (cc: CountryCode | undefined) => (cc ? COUNTRIES[cc]?.en : undefined);

export interface CountryEvidence {
  country?: string | null;
  address?: string | null;
  emails?: string[];
  website?: string | null;
  phoneCountry?: CountryCode;
  locale?: string | null;
}

/** Best guess for the card's country, with the reason (for evidence / confidence). */
export function inferCountry(e: CountryEvidence): {
  cc?: CountryCode;
  by?: "name" | "zip-prefix" | "phone" | "tld" | "locale";
} {
  const byName = countryFromName(e.country);
  if (byName) return { cc: byName, by: "name" };
  const byZip = countryFromZipPrefix(e.address);
  if (byZip) return { cc: byZip, by: "zip-prefix" };
  if (e.phoneCountry && e.phoneCountry in COUNTRIES) return { cc: e.phoneCountry, by: "phone" };
  for (const d of [...(e.emails ?? []), e.website ?? ""]) {
    const cc = countryFromDomain(d);
    if (cc) return { cc, by: "tld" };
  }
  const byLocale = countryFromLocale(e.locale);
  if (byLocale) return { cc: byLocale, by: "locale" };
  return {};
}
