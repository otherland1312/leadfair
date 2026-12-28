// Synthetic identities for the card benchmark: cards rendered from generated identities, no real
// personal data.
//   - names are random combinations of common given and family names (no real person is meant);
//   - companies are random word combinations; every email/website uses the reserved `.example`
//     TLD (RFC 2606), so no address can reach a real mailbox or site;
//   - phone numbers come from fictional-phones.ts: regulator drama ranges where they exist (UK, US,
//     DE, FR), otherwise leading digits that no national numbering plan allocates.
import { parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";
import { fictionalPhone, fictionalReason, format } from "./fictional-phones.ts";

export type Rand = () => number;
export function rng(seed: number): Rand {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export const pick = <T>(r: Rand, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
const digits = (r: Rand, n: number) => Array.from({ length: n }, () => Math.floor(r() * 10)).join("");

export type Lang = "de" | "en" | "fr" | "it" | "pl" | "zh" | "ja";

export interface Identity {
  lang: Lang;
  country: CountryCode;
  countryName: string; // English, as in ContactFields.country
  printedCountry?: string; // as printed (local language), when the card prints a country
  honorific?: string;
  givenName: string;
  familyName: string;
  /** name as printed on the card */
  printedName: string;
  jobTitle: string;
  department?: string;
  companyBase: string;
  legalForm: string;
  /** company as printed (may use a variant spelling of the legal form) */
  printedCompany: string;
  /** normalised official name (canonical legal form) */
  company: string;
  email: string;
  website: string;
  /** printed website */
  printedWebsite: string;
  street: string;
  zip: string;
  city: string;
  /** address line as printed with zip + city */
  printedCityLine: string;
  phone?: { printed: string; e164: string };
  mobile?: { printed: string; e164: string };
  fax?: { printed: string; e164: string };
}

interface LocaleData {
  country: CountryCode;
  countryName: string;
  printedCountry: string;
  given: string[];
  family: string[];
  honorifics: string[];
  titles: string[];
  departments: string[];
  words: string[];
  industries: string[];
  legalForms: { canonical: string; variants: string[] }[];
  streets: string[];
  cities: { city: string; zip: () => string }[];
  cityLine: (zip: string, city: string) => string;
  phone: (r: Rand) => { national: string; e164: string } | null;
  mobile: (r: Rand) => { national: string; e164: string } | null;
  latin: boolean;
}

/** Random national number that libphonenumber accepts as valid, formatted nationally. */
function validNumber(r: Rand, cc: CountryCode, prefixes: string[], len: number, wantMobile: boolean) {
  for (let i = 0; i < 200; i++) {
    const p = pick(r, prefixes);
    const n = p + digits(r, len - p.length);
    const ph = parsePhoneNumberFromString(n, cc);
    if (!ph?.isValid()) continue;
    const t = ph.getType();
    if (wantMobile ? t !== "MOBILE" : t === "MOBILE") continue;
    return { national: ph.formatNational(), e164: ph.number as string };
  }
  return null;
}
const fixed = (national: string, cc: CountryCode) => {
  const ph = parsePhoneNumberFromString(national, cc)!;
  return { national: ph.formatNational(), e164: ph.number as string };
};

export function locales(_r: Rand): Record<string, LocaleData> {
  return {
    DE: {
      country: "DE",
      countryName: "Germany",
      printedCountry: "Deutschland",
      latin: true,
      given: [
        "Anna",
        "Lukas",
        "Sophie",
        "Jonas",
        "Marie",
        "Felix",
        "Lea",
        "Maximilian",
        "Hannah",
        "Paul",
        "Katrin",
        "Thomas",
        "Sabine",
        "Jürgen",
        "Birgit",
        "Stefan",
      ],
      family: [
        "Müller",
        "Schmidt",
        "Schneider",
        "Fischer",
        "Weber",
        "Meyer",
        "Wagner",
        "Becker",
        "Hoffmann",
        "Schäfer",
        "Koch",
        "Richter",
        "Klein",
        "Wolf",
        "Neumann",
        "Krüger",
      ],
      honorifics: ["Dr.", "Dipl.-Ing.", "Prof. Dr.", "Dr.-Ing."],
      titles: [
        "Leiterin Einkauf",
        "Vertriebsleiter",
        "Geschäftsführer",
        "Key Account Manager",
        "Technischer Leiter",
        "Projektingenieurin",
        "Leiter Marketing",
        "Produktmanagerin",
      ],
      departments: ["Abteilung Beschaffung", "Vertrieb Inland", "Forschung & Entwicklung"],
      words: ["Nord", "Rhein", "Alpen", "Hansa", "Brückner", "Weser", "Lindner", "Falk", "Sonnen", "Eichen"],
      industries: ["Maschinenbau", "Antriebstechnik", "Logistik", "Kunststofftechnik", "Elektronik", "Verpackung"],
      legalForms: [
        { canonical: "GmbH", variants: ["GmbH", "Gmbh", "G.m.b.H."] },
        { canonical: "AG", variants: ["AG"] },
        { canonical: "GmbH & Co. KG", variants: ["GmbH & Co. KG", "GmbH & Co KG"] },
        { canonical: "SE", variants: ["SE"] },
      ],
      streets: ["Industriestraße 12", "Am Messegelände 4", "Hauptstraße 87", "Lindenallee 3a", "Gewerbepark 21"],
      cities: [
        { city: "Hannover", zip: () => "30159" },
        { city: "Stuttgart", zip: () => "70173" },
        { city: "Hamburg", zip: () => "20095" },
        { city: "Köln", zip: () => "50667" },
        { city: "Leipzig", zip: () => "04109" },
      ],
      cityLine: (z, c) => `${z} ${c}`,
      phone: (rr) => validNumber(rr, "DE", ["30", "40", "511", "711", "221", "341", "89"], 10, false),
      mobile: (rr) => validNumber(rr, "DE", ["151", "160", "170", "176"], 11, true),
    },
    AT: {
      country: "AT",
      countryName: "Austria",
      printedCountry: "Österreich",
      latin: true,
      given: ["Elisabeth", "Florian", "Theresa", "Markus", "Johanna", "Andreas"],
      family: ["Gruber", "Huber", "Bauer", "Wagner", "Pichler", "Steiner"],
      honorifics: ["Mag.", "DI", "Dr."],
      titles: ["Prokuristin", "Verkaufsleiter", "Leiterin Qualitätsmanagement"],
      departments: ["Abteilung Export"],
      words: ["Donau", "Tauern", "Alpin", "Inn"],
      industries: ["Anlagenbau", "Holztechnik", "Messtechnik"],
      legalForms: [
        { canonical: "GmbH", variants: ["GmbH"] },
        { canonical: "AG", variants: ["AG"] },
      ],
      streets: ["Mariahilfer Straße 45", "Industriezeile 8"],
      cities: [
        { city: "Wien", zip: () => "1060" },
        { city: "Linz", zip: () => "4020" },
        { city: "Graz", zip: () => "8010" },
      ],
      cityLine: (z, c) => `A-${z} ${c}`,
      phone: (rr) => validNumber(rr, "AT", ["1", "732", "316"], 10, false),
      mobile: (rr) => validNumber(rr, "AT", ["664", "676", "699"], 11, true),
    },
    CH: {
      country: "CH",
      countryName: "Switzerland",
      printedCountry: "Schweiz",
      latin: true,
      given: ["Reto", "Corinne", "Urs", "Nadine", "Beat", "Simone"],
      family: ["Meier", "Keller", "Brunner", "Baumann", "Frei", "Zimmermann"],
      honorifics: ["Dr."],
      titles: ["Head of Sales", "Leiter Technik", "Account Managerin"],
      departments: ["Business Unit Medtech"],
      words: ["Helvetia", "Säntis", "Limmat", "Rigi"],
      industries: ["Präzisionstechnik", "Medtech", "Automation"],
      legalForms: [
        { canonical: "AG", variants: ["AG"] },
        { canonical: "GmbH", variants: ["GmbH"] },
      ],
      streets: ["Bahnhofstrasse 10", "Seestrasse 101"],
      cities: [
        { city: "Zürich", zip: () => "8001" },
        { city: "Basel", zip: () => "4051" },
      ],
      cityLine: (z, c) => `CH-${z} ${c}`,
      phone: (rr) => validNumber(rr, "CH", ["44", "61", "31"], 9, false),
      mobile: (rr) => validNumber(rr, "CH", ["79", "78", "76"], 9, true),
    },
    GB: {
      country: "GB",
      countryName: "United Kingdom",
      printedCountry: "United Kingdom",
      latin: true,
      given: ["Oliver", "Amelia", "Harry", "Isla", "George", "Emily", "James", "Charlotte"],
      family: ["Smith", "Jones", "Taylor", "Brown", "Evans", "Wilson", "Thompson", "Walker"],
      honorifics: ["Dr"],
      titles: ["Sales Director", "Procurement Manager", "Head of Engineering", "Business Development Manager"],
      departments: ["Aerospace Division", "Department of Operations"],
      words: ["Albion", "Thames", "Kestrel", "Pennine", "Harbour"],
      industries: ["Engineering", "Systems", "Components", "Instruments"],
      legalForms: [
        { canonical: "Ltd.", variants: ["Ltd", "Ltd."] },
        { canonical: "PLC", variants: ["plc", "PLC"] },
        { canonical: "Limited", variants: ["Limited"] },
      ],
      streets: ["14 Riverside Way", "2 Kingsway", "Unit 7, Harbour Park"],
      cities: [
        { city: "London", zip: () => "EC1A 1BB" },
        { city: "Manchester", zip: () => "M1 1AE" },
        { city: "Leeds", zip: () => "LS1 4AP" },
      ],
      cityLine: (z, c) => `${c} ${z}`,
      phone: (rr) => fixed(`020 7946 0${digits(rr, 3)}`, "GB"),
      mobile: () => null, // UK cards print no mobile number
    },
    US: {
      country: "US",
      countryName: "United States",
      printedCountry: "USA",
      latin: true,
      given: ["Michael", "Jennifer", "David", "Jessica", "Robert", "Ashley"],
      family: ["Johnson", "Williams", "Miller", "Davis", "Garcia", "Martinez"],
      honorifics: [],
      titles: ["VP Sales", "Regional Manager", "Purchasing Agent", "CTO"],
      departments: ["Industrial Division"],
      words: ["Liberty", "Summit", "Pioneer", "Lakeside"],
      industries: ["Technologies", "Manufacturing", "Robotics"],
      legalForms: [
        { canonical: "Inc.", variants: ["Inc.", "Inc"] },
        { canonical: "LLC", variants: ["LLC"] },
        { canonical: "Corp.", variants: ["Corp."] },
      ],
      streets: ["100 Main Street", "2500 Commerce Blvd, Suite 300"],
      cities: [
        { city: "Chicago", zip: () => "60601" },
        { city: "Austin", zip: () => "78701" },
      ],
      cityLine: (z, c) => `${c}, ${c === "Chicago" ? "IL" : "TX"} ${z}`,
      phone: (rr) => fixed(`(312) 555-01${digits(rr, 2)}`, "US"),
      mobile: (rr) => fixed(`(512) 555-01${digits(rr, 2)}`, "US"),
    },
    FR: {
      country: "FR",
      countryName: "France",
      printedCountry: "France",
      latin: true,
      given: ["Camille", "Louis", "Chloé", "Hugo", "Léa", "Mathieu", "Élodie", "Nicolas"],
      family: ["Martin", "Bernard", "Dubois", "Lefèvre", "Moreau", "Laurent", "Girard", "Fontaine"],
      honorifics: ["Dr"],
      titles: ["Directrice commerciale", "Responsable achats", "Ingénieur d'affaires", "Chef de projet"],
      departments: ["Direction des achats", "Département export"],
      words: ["Lumière", "Atlantique", "Provence", "Lyonnaise", "Azur"],
      industries: ["Industrie", "Systèmes", "Emballage", "Électronique"],
      legalForms: [
        { canonical: "SAS", variants: ["SAS", "S.A.S."] },
        { canonical: "SARL", variants: ["SARL"] },
        { canonical: "S.A.", variants: ["S.A.", "SA"] },
      ],
      streets: ["12 rue de la République", "45 avenue des Champs", "3 boulevard Pasteur"],
      cities: [
        { city: "Paris", zip: () => "75008" },
        { city: "Lyon", zip: () => "69002" },
        { city: "Toulouse", zip: () => "31000" },
      ],
      cityLine: (z, c) => `${z} ${c}`,
      phone: (rr) => validNumber(rr, "FR", ["01", "04", "05"], 10, false),
      mobile: (rr) => validNumber(rr, "FR", ["06", "07"], 10, true),
    },
    IT: {
      country: "IT",
      countryName: "Italy",
      printedCountry: "Italia",
      latin: true,
      given: ["Giulia", "Marco", "Francesca", "Alessandro", "Chiara", "Luca", "Sara", "Matteo"],
      family: ["Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci"],
      honorifics: ["Dott.", "Ing.", "Dott.ssa"],
      titles: ["Direttore Commerciale", "Responsabile Acquisti", "Export Manager", "Area Manager"],
      departments: ["Ufficio Tecnico", "Direzione Vendite"],
      words: ["Adriatica", "Lombarda", "Vesuvio", "Tirrena", "Dolomiti"],
      industries: ["Meccanica", "Impianti", "Automazione", "Packaging"],
      legalForms: [
        { canonical: "S.p.A.", variants: ["S.p.A.", "SpA", "SPA"] },
        { canonical: "S.r.l.", variants: ["S.r.l.", "Srl", "S.R.L."] },
      ],
      streets: ["Via Roma 21", "Corso Venezia 8", "Viale dell'Industria 54"],
      cities: [
        { city: "Milano", zip: () => "20121" },
        { city: "Bologna", zip: () => "40121" },
        { city: "Torino", zip: () => "10121" },
      ],
      cityLine: (z, c) => `${z} ${c}`,
      phone: (rr) => validNumber(rr, "IT", ["02", "051", "011"], 10, false),
      mobile: (rr) => validNumber(rr, "IT", ["347", "333", "320"], 10, true),
    },
    PL: {
      country: "PL",
      countryName: "Poland",
      printedCountry: "Polska",
      latin: true,
      given: ["Anna", "Piotr", "Katarzyna", "Tomasz", "Magdalena", "Krzysztof", "Agnieszka", "Paweł"],
      family: ["Nowak", "Kowalski", "Wiśniewska", "Wójcik", "Kamińska", "Lewandowski", "Zieliński", "Szymańska"],
      honorifics: ["mgr inż.", "dr inż.", "dr"],
      titles: ["Kierownik Działu Zakupów", "Dyrektor Handlowy", "Specjalista ds. Sprzedaży", "Inżynier Projektu"],
      departments: ["Dział Logistyki"],
      words: ["Wisła", "Mazowia", "Tatry", "Bałtyk", "Polmet"],
      industries: ["Technika", "Automatyka", "Systemy"],
      legalForms: [
        { canonical: "sp. z o.o.", variants: ["Sp. z o.o.", "sp. z o.o."] },
        { canonical: "S.A.", variants: ["S.A."] },
      ],
      streets: ["ul. Marszałkowska 10", "ul. Przemysłowa 5", "al. Jerozolimskie 100"],
      cities: [
        { city: "Warszawa", zip: () => "00-950" },
        { city: "Kraków", zip: () => "31-002" },
        { city: "Poznań", zip: () => "61-701" },
      ],
      cityLine: (z, c) => `${z} ${c}`,
      phone: (rr) => validNumber(rr, "PL", ["22", "12", "61"], 9, false),
      mobile: (rr) => validNumber(rr, "PL", ["50", "60", "69", "79"], 9, true),
    },
    CN: {
      country: "CN",
      countryName: "China",
      printedCountry: "中国",
      latin: false,
      given: ["伟", "芳", "小明", "静", "磊", "晓丽", "建国", "娜娜"],
      family: ["王", "李", "张", "刘", "陈", "杨", "赵", "欧阳"],
      honorifics: [],
      titles: ["销售经理", "采购总监", "总经理", "技术工程师"],
      departments: ["销售部", "采购部"],
      words: ["华信", "东方", "宏达", "金桥", "博远"],
      industries: ["机械", "电子科技", "自动化"],
      legalForms: [
        { canonical: "有限公司", variants: ["有限公司"] },
        { canonical: "股份有限公司", variants: ["股份有限公司"] },
      ],
      streets: ["浦东新区张江路88号", "朝阳区建国路100号", "天河区天河路385号"],
      cities: [
        { city: "上海市", zip: () => "201203" },
        { city: "北京市", zip: () => "100022" },
        { city: "广州市", zip: () => "510620" },
      ],
      cityLine: (z, c) => `${c} ${z}`,
      phone: (rr) => validNumber(rr, "CN", ["21", "10", "20"], 10, false),
      mobile: (rr) => validNumber(rr, "CN", ["138", "139", "186", "135"], 11, true),
    },
    JP: {
      country: "JP",
      countryName: "Japan",
      printedCountry: "日本",
      latin: false,
      given: ["太郎", "花子", "健", "由美", "大輔", "美咲", "翔太", "陽子"],
      family: ["田中", "佐藤", "鈴木", "高橋", "渡辺", "伊藤", "山本", "中村"],
      honorifics: [],
      titles: ["部長", "課長", "営業担当", "主任技師"],
      departments: ["営業部", "技術部", "購買部"],
      words: ["サンプル", "ミライ", "アオバ", "ヒカリ", "トーワ"],
      industries: ["工業", "精機", "電子", "システムズ"],
      legalForms: [
        { canonical: "株式会社", variants: ["株式会社"] },
        { canonical: "合同会社", variants: ["合同会社"] },
      ],
      streets: ["港区芝公園1-2-3", "中央区日本橋2-5-1", "北区梅田3-1-1"],
      cities: [
        { city: "東京都", zip: () => "105-0011" },
        { city: "大阪市", zip: () => "530-0001" },
      ],
      cityLine: (z, c) => `〒${z} ${c}`,
      phone: (rr) => validNumber(rr, "JP", ["3", "6"], 10, false),
      mobile: (rr) => validNumber(rr, "JP", ["90", "80", "70"], 11, true),
    },
  };
}

export const LANG_OF: Record<string, Lang> = {
  DE: "de",
  AT: "de",
  CH: "de",
  GB: "en",
  US: "en",
  FR: "fr",
  IT: "it",
  PL: "pl",
  CN: "zh",
  JP: "ja",
};

const ascii = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ß/g, "ss")
    .replace(/ł/g, "l")
    .replace(/Ł/g, "L")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");

const ROMAJI: Record<string, string> = {
  田中: "tanaka",
  佐藤: "sato",
  鈴木: "suzuki",
  高橋: "takahashi",
  渡辺: "watanabe",
  伊藤: "ito",
  山本: "yamamoto",
  中村: "nakamura",
  太郎: "taro",
  花子: "hanako",
  健: "ken",
  由美: "yumi",
  大輔: "daisuke",
  美咲: "misaki",
  翔太: "shota",
  陽子: "yoko",
  サンプル: "sample",
  ミライ: "mirai",
  アオバ: "aoba",
  ヒカリ: "hikari",
  トーワ: "towa",
};
const PINYIN: Record<string, string> = {
  王: "wang",
  李: "li",
  张: "zhang",
  刘: "liu",
  陈: "chen",
  杨: "yang",
  赵: "zhao",
  欧阳: "ouyang",
  伟: "wei",
  芳: "fang",
  小明: "xiaoming",
  静: "jing",
  磊: "lei",
  晓丽: "xiaoli",
  建国: "jianguo",
  娜娜: "nana",
  华信: "huaxin",
  东方: "dongfang",
  宏达: "hongda",
  金桥: "jinqiao",
  博远: "boyuan",
};

export function makeIdentity(r: Rand, cc: string): Identity {
  const L = locales(r)[cc]!;
  const lang = LANG_OF[cc]!;
  const givenName = pick(r, L.given);
  const familyName = pick(r, L.family);
  const honorific = L.honorifics.length && r() < 0.25 ? pick(r, L.honorifics) : undefined;
  const lf = pick(r, L.legalForms);
  const variant = pick(r, lf.variants);
  const w = pick(r, L.words);
  const ind = pick(r, L.industries);
  const companyBase = L.latin ? `${w} ${ind}` : `${w}${ind}`;
  const isJaPrefix = cc === "JP" && lf.canonical === "株式会社" && r() < 0.5;
  const printedCompany = L.latin
    ? `${companyBase} ${variant}`
    : isJaPrefix
      ? `${variant}${companyBase}`
      : `${companyBase}${variant}`;
  const company = L.latin
    ? `${companyBase} ${lf.canonical}`
    : isJaPrefix
      ? `${lf.canonical}${companyBase}`
      : `${companyBase}${lf.canonical}`;
  const romanW = cc === "JP" ? (ROMAJI[w] ?? "co") : cc === "CN" ? (PINYIN[w] ?? "co") : ascii(w);
  const romanInd = L.latin ? ascii(ind).slice(0, 8) : "";
  const domain = `${romanW}${romanInd ? "-" + romanInd : ""}.example`;
  const gr =
    cc === "JP" ? (ROMAJI[givenName] ?? "user") : cc === "CN" ? (PINYIN[givenName] ?? "user") : ascii(givenName);
  const fr =
    cc === "JP" ? (ROMAJI[familyName] ?? "user") : cc === "CN" ? (PINYIN[familyName] ?? "user") : ascii(familyName);
  const localPart = pick(r, [`${gr}.${fr}`, `${gr[0]}.${fr}`, `${fr}`, `${gr}${fr[0]}`]);
  const city = pick(r, L.cities);
  const zip = city.zip();
  const printedName = L.latin
    ? `${honorific ? honorific + " " : ""}${givenName} ${familyName}`
    : cc === "JP"
      ? `${familyName} ${givenName}`
      : `${familyName}${givenName}`;
  // The locale draws a realistic number first (same random stream as before, so names, layouts and
  // every other field stay as they were); it is then swapped for a fictional one of the same kind.
  const fictional = (n: { national: string; e164: string } | null, kind: "fixed" | "mobile") => {
    if (!n || fictionalReason(n.e164)) return n;
    const f = fictionalPhone(cc, kind, n.e164);
    return { national: f.national, e164: f.e164 };
  };
  const ph = fictional(L.phone(r), "fixed");
  const mo = r() < 0.75 ? fictional(L.mobile(r), "mobile") : null;
  const intl = r() < 0.6;
  const fmt = (n: { national: string; e164: string }) => (intl ? format(n.e164).international : n.national);
  const dept = r() < 0.2 ? pick(r, L.departments) : undefined;
  const www = r() < 0.6;
  return {
    lang,
    country: L.country,
    countryName: L.countryName,
    printedCountry: r() < 0.4 ? L.printedCountry : undefined,
    honorific,
    givenName,
    familyName,
    printedName,
    jobTitle: pick(r, L.titles),
    department: dept,
    companyBase,
    legalForm: lf.canonical,
    printedCompany,
    company,
    email: `${localPart}@${domain}`,
    website: `https://${www ? "www." : ""}${domain}`,
    printedWebsite: `${www ? "www." : ""}${domain}`,
    street: pick(r, L.streets),
    zip,
    city: city.city,
    printedCityLine: L.cityLine(zip, city.city),
    ...(ph ? { phone: { printed: fmt(ph), e164: ph.e164 } } : {}),
    ...(mo ? { mobile: { printed: fmt(mo), e164: mo.e164 } } : {}),
  };
}
