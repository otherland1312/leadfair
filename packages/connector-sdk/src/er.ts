// @relation(REQ-F-061, scope=file)
// Entity resolution (ADR-011, SPEC-11): normalise -> block -> Fellegi-Sunter score -> band.
// Deterministic and explainable: every score carries its per-field contributions (log2 m/u
// weights). The same scorer runs against local contacts and against CRM search results.
// Weights and thresholds are placeholders until tuned on a labelled pair set.
import type { ErThresholds } from "@leadfair/domain";

// ---------------------------------------------------------------- normalisers
const fold = (s: string) =>
  s
    .replace(/ß/g, "ss")
    .replace(/[äÄ]/g, "ae")
    .replace(/[öÖ]/g, "oe")
    .replace(/[üÜ]/g, "ue")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "");
/** "Müller" and "Mueller" fold to the same string; "Muller" (accent dropped by OCR) does not, the phonetic level catches it. */
export const normName = (s?: string) =>
  fold((s ?? "").trim().toLowerCase())
    .replace(/^(dr|prof|dipl|ing|herr|frau|mr|mrs|ms)\.?\s+/g, "")
    .replace(/[^a-z\s-]/g, "")
    .replace(/\s+/g, " ")
    .trim();

/** the legal form of a company name ("gmbh", "ag", ...), or "" */
export function legalForm(s?: string): string {
  const m = fold((s ?? "").toLowerCase()).match(LEGAL_FORMS_ONLY);
  return m
    ? m
        .map((x) => x.replace(/[^a-z&]/g, ""))
        .filter((x) => !["holding", "group", "gruppe", "co"].includes(x))
        .join(" ")
    : "";
}
const LEGAL_FORMS_ONLY =
  /\b(gmbh\s*&\s*co\.?\s*kg(aa)?|gmbh|mbh|ag|kgaa|kg|ohg|gbr|ug|e\.?\s?v|se|inc|incorporated|ltd|limited|llc|plc|corp|corporation|sa|sarl|sas|bv|nv|srl|spa|oy|ab|as|aps)\b/g;
const LEGAL_FORMS =
  /\b(gmbh\s*&\s*co\.?\s*kg(aa)?|gmbh|mbh|ag|kgaa|kg|ohg|gbr|ug|haftungsbeschraenkt|e\.?\s?v|se|co|inc|incorporated|ltd|limited|llc|plc|corp|corporation|sa|sarl|sas|bv|nv|srl|spa|oy|ab|as|aps|holding|group|gruppe)\b\.?/g;
export const normCompany = (s?: string) =>
  fold((s ?? "").toLowerCase())
    .replace(/&/g, " & ")
    .replace(LEGAL_FORMS, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * the search tokens of a company name for a CRM account search (the scorer decides afterwards). Legal
 * forms, titles, articles and generic industry words are dropped ("Dr. Oetker" -> oetker, "The Boston Consulting
 * Group" -> boston, "Deutsche Bahn AG" -> bahn); the rest is ordered longest first. Each token is returned as typed
 * (raw, accents kept, for a CRM that stores "Müller") and folded ("mueller") when the two differ.
 */
const GENERIC = new Set(
  "the der die das den dem des und and of von van de du la le el y et dr prof ing dipl herr frau st sankt deutsche deutschland german germany international intl europe european euro global holding group gruppe gesellschaft company companies consulting beratung services service solutions systems system technik technologies technology tech software industries industrie werke werk handel trading partner partners management".split(
    " ",
  ),
);
export function companySearchTokens(name?: string): { raw: string; folded: string }[] {
  const out: { raw: string; folded: string }[] = [];
  for (const raw of String(name ?? "")
    .trim()
    .split(/[\s,.;&/()+'"-]+/)) {
    if (raw.length < 2) continue;
    const folded = normCompany(raw);
    if (
      !folded ||
      folded.length < 2 ||
      GENERIC.has(folded) ||
      /^\d+$/.test(folded) ||
      out.some((x) => x.folded === folded)
    )
      continue;
    out.push({ raw, folded });
  }
  return out.sort((a, b) => b.folded.length - a.folded.length);
}

/** German / EU postcode reduced to its digits and letters ("D-30159" -> "30159"); "" when empty */
export const normPostcode = (s?: string | null) =>
  String(s ?? "")
    .toUpperCase()
    .replace(/^D-?(?=\d{5}$)/, "")
    .replace(/[^A-Z0-9]/g, "");

/** Consumer mail domains: no organization evidence, and Gmail dots/+tags are insignificant. */
export const CONSUMER_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "gmx.de",
  "gmx.net",
  "gmx.at",
  "gmx.ch",
  "web.de",
  "t-online.de",
  "freenet.de",
  "posteo.de",
  "mail.de",
  "yahoo.com",
  "yahoo.de",
  "outlook.com",
  "outlook.de",
  "hotmail.com",
  "hotmail.de",
  "live.com",
  "live.de",
  "icloud.com",
  "me.com",
  "aol.com",
  "protonmail.com",
  "proton.me",
  "arcor.de",
  "online.de",
  "bluewin.ch",
]);

export function normEmailCanonical(e?: string): string {
  const s = (e ?? "").trim().toLowerCase();
  const at = s.lastIndexOf("@");
  if (at < 1) return s;
  let local = s.slice(0, at);
  let domain = s.slice(at + 1);
  if (domain === "googlemail.com") domain = "gmail.com";
  if (CONSUMER_DOMAINS.has(domain)) {
    local = local.split("+")[0]!;
    if (domain === "gmail.com") local = local.replace(/\./g, "");
  }
  return `${local}@${domain}`;
}

export function domainOf(s?: string): string {
  const v = (s ?? "").trim().toLowerCase();
  if (!v) return "";
  const host =
    v.includes("@") && !v.includes("/")
      ? v.slice(v.lastIndexOf("@") + 1)
      : v.replace(/^[a-z]+:\/\//, "").split(/[/?#:]/)[0]!;
  return host.replace(/^www\d?\./, "").replace(/\.$/, "");
}

/** A CRM website or domain value as a bare host ("https://www.Example.com/x" -> "example.com"); null when empty. */
export function websiteHost(v: unknown): string | null {
  return domainOf(v === null || v === undefined ? "" : String(v)) || null;
}

/** The search token of a company name: its longest significant token, as typed ("Dr. Oetker" -> "Oetker"). */
export function companyNameToken(name?: string): string | null {
  return companySearchTokens(name)[0]?.raw ?? null;
}

/** A CRM timestamp (ISO text or epoch milliseconds) as ISO text; null when empty or invalid. */
export function isoTime(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  const t = /^\d+$/.test(String(v)) ? Number(v) : Date.parse(String(v));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Organization domain from website or a non-consumer e-mail. */
export function orgDomain(p: { website?: string; email?: string }): string {
  const w = domainOf(p.website);
  if (w && !CONSUMER_DOMAINS.has(w)) return w;
  const e = domainOf(p.email);
  return e && !CONSUMER_DOMAINS.has(e) ? e : "";
}

const CALLING_CODES: Record<string, string> = {
  DE: "49",
  AT: "43",
  CH: "41",
  NL: "31",
  BE: "32",
  FR: "33",
  IT: "39",
  ES: "34",
  GB: "44",
  US: "1",
  PL: "48",
  DK: "45",
  SE: "46",
  CZ: "420",
};
/** E.164 (+4951112345). Numbers without a country code get the default country's prefix. "" if implausible. */
export function e164(raw?: string, defaultCountry = "DE"): string {
  let s = (raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/\(0\)/g, "").replace(/[^\d+]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  else if (s.startsWith("0")) s = `+${CALLING_CODES[defaultCountry] ?? "49"}${s.slice(1)}`;
  else if (!s.startsWith("+")) s = `+${CALLING_CODES[defaultCountry] ?? "49"}${s}`;
  s = `+${s.slice(1).replace(/\+/g, "")}`;
  return /^\+\d{7,15}$/.test(s) ? s : "";
}

// ---------------------------------------------------------------- phonetics
/** Kölner Phonetik (Postel 1969): German phonetic code. */
export function koelner(input?: string): string {
  const s = fold((input ?? "").toUpperCase()).replace(/[^A-Z]/g, "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const prev = s[i - 1] ?? "";
    const next = s[i + 1] ?? "";
    let code = "";
    if ("AEIJOUY".includes(c)) code = "0";
    else if (c === "H") code = "-";
    else if (c === "B") code = "1";
    else if (c === "P") code = next === "H" ? "3" : "1";
    else if (c === "D" || c === "T") code = "CSZ".includes(next) && next !== "" ? "8" : "2";
    else if ("FVW".includes(c)) code = "3";
    else if ("GKQ".includes(c)) code = "4";
    else if (c === "C") {
      if (i === 0) code = "AHKLOQRUX".includes(next) && next !== "" ? "4" : "8";
      else code = "SZ".includes(prev) ? "8" : "AHKOQUX".includes(next) && next !== "" ? "4" : "8";
    } else if (c === "X") code = "CKQ".includes(prev) && prev !== "" ? "8" : "48";
    else if (c === "L") code = "5";
    else if (c === "M" || c === "N") code = "6";
    else if (c === "R") code = "7";
    else if (c === "S" || c === "Z") code = "8";
    out += code;
  }
  const collapsed = out.replace(/-/g, "").replace(/(.)\1+/g, "$1");
  return collapsed.length ? collapsed[0] + collapsed.slice(1).replace(/0/g, "") : "";
}

/** Metaphone (Philips 1990), for non-German names. ADR-011 names Double Metaphone; this is the original Metaphone. */
export function metaphone(input?: string): string {
  let w = fold((input ?? "").toUpperCase()).replace(/[^A-Z]/g, "");
  if (!w) return "";
  w = w.replace(/([^C])\1+/g, "$1");
  if (/^(KN|GN|PN|AE|WR)/.test(w)) w = w.slice(1);
  if (w[0] === "X") w = `S${w.slice(1)}`;
  if (w.startsWith("WH")) w = `W${w.slice(2)}`;
  const V = "AEIOU";
  const at = (i: number) => w[i] ?? "";
  let out = "";
  for (let i = 0; i < w.length; i++) {
    const c = w[i]!;
    const n = at(i + 1);
    const p = at(i - 1);
    switch (c) {
      case "A":
      case "E":
      case "I":
      case "O":
      case "U":
        if (i === 0) out += c;
        break;
      case "B":
        if (!(p === "M" && i === w.length - 1)) out += "B";
        break;
      case "C":
        if (n === "I" && at(i + 2) === "A") out += "X";
        else if (n === "H") out += p === "S" ? "K" : "X";
        else if ("IEY".includes(n) && n !== "") out += p === "S" ? "" : "S";
        else out += "K";
        break;
      case "D":
        out += n === "G" && "EIY".includes(at(i + 2)) && at(i + 2) !== "" ? "J" : "T";
        break;
      case "G":
        if (n === "H" && !(i + 2 >= w.length || V.includes(at(i + 2)))) break;
        if (n === "N" && (i + 2 === w.length || (at(i + 2) === "E" && at(i + 3) === "D" && i + 4 === w.length))) break;
        out += "IEY".includes(n) && n !== "" && p !== "G" ? "J" : "K";
        break;
      case "H":
        if (V.includes(n) && n !== "" && !"CSPTG".includes(p)) out += "H";
        break;
      case "K":
        if (p !== "C") out += "K";
        break;
      case "P":
        out += n === "H" ? "F" : "P";
        break;
      case "Q":
        out += "K";
        break;
      case "S":
        if (n === "H" || (n === "I" && "OA".includes(at(i + 2)) && at(i + 2) !== "")) out += "X";
        else out += "S";
        break;
      case "T":
        if (n === "I" && "OA".includes(at(i + 2)) && at(i + 2) !== "") out += "X";
        else if (n === "H") out += "0";
        else if (!(n === "C" && at(i + 2) === "H")) out += "T";
        break;
      case "V":
        out += "F";
        break;
      case "W":
      case "Y":
        if (V.includes(n) && n !== "") out += c;
        break;
      case "X":
        out += "KS";
        break;
      case "Z":
        out += "S";
        break;
      default:
        out += c; // F J L M N R
    }
  }
  return out;
}

// ---------------------------------------------------------------- string similarity
export function jaroWinkler(a: string, b: string): number {
  if (a === b) return a ? 1 : 0;
  if (!a || !b) return 0;
  const range = Math.max(0, Math.floor(Math.max(a.length, b.length) / 2) - 1);
  const am = new Array<boolean>(a.length).fill(false);
  const bm = new Array<boolean>(b.length).fill(false);
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    for (let j = Math.max(0, i - range); j < Math.min(b.length, i + range + 1); j++) {
      if (bm[j] || a[i] !== b[j]) continue;
      am[i] = bm[j] = true;
      m++;
      break;
    }
  }
  if (!m) return 0;
  let t = 0;
  for (let i = 0, k = 0; i < a.length; i++) {
    if (!am[i]) continue;
    while (!bm[k]) k++;
    if (a[i] !== b[k]) t++;
    k++;
  }
  const jaro = (m / a.length + m / b.length + (m - t / 2) / m) / 3;
  let l = 0;
  while (l < 4 && a[l] === b[l]) l++;
  return jaro + l * 0.1 * (1 - jaro);
}

/** pg_trgm-style trigram similarity (Jaccard of padded word trigrams). */
export function trigram(a: string, b: string): number {
  const grams = (s: string) => {
    const g = new Set<string>();
    for (const w of s.split(/\s+/).filter(Boolean)) {
      const p = `  ${w} `;
      for (let i = 0; i < p.length - 2; i++) g.add(p.slice(i, i + 3));
    }
    return g;
  };
  const x = grams(a);
  const y = grams(b);
  if (!x.size || !y.size) return 0;
  let inter = 0;
  for (const g of x) if (y.has(g)) inter++;
  return inter / (x.size + y.size - inter);
}

const NICKNAMES: string[][] = [
  ["robert", "bob", "rob", "bobby"],
  ["william", "bill", "will", "billy"],
  ["richard", "rick", "dick", "rich"],
  ["james", "jim", "jimmy"],
  ["michael", "mike", "micha", "michi"],
  ["thomas", "tom", "tommy"],
  ["christopher", "chris"],
  ["christian", "chris"],
  ["christina", "christine", "chris", "tina"],
  ["katharina", "kathrin", "katrin", "kathi", "kati", "katja", "catherine", "kate"],
  ["elisabeth", "elizabeth", "lisa", "liz", "beth", "elli"],
  ["johannes", "hans", "johann", "jo"],
  ["josef", "joseph", "sepp", "joe", "jupp"],
  ["alexander", "alex", "sascha"],
  ["alexandra", "alex", "sandra"],
  ["matthias", "mathias", "matze", "matt"],
  ["stefan", "stephan", "steffen"],
  ["andreas", "andi", "andy"],
  ["wolfgang", "wolf"],
  ["friedrich", "fritz"],
  ["margarete", "margaret", "grete", "maggie", "greta"],
  ["susanne", "susan", "sanne", "susi", "sue"],
  ["daniel", "dan", "dani"],
  ["benjamin", "ben", "benni"],
  ["nikolaus", "nicholas", "niko", "nick", "klaus"],
  ["jennifer", "jenny"],
  ["anthony", "tony", "anton"],
  ["edward", "ed", "eddie"],
  ["joachim", "achim"],
  ["juergen", "jurgen", "jorg", "joerg"],
];
const NICK = new Map<string, Set<string>>();
for (const g of NICKNAMES) for (const n of g) NICK.set(n, new Set([...(NICK.get(n) ?? []), ...g]));
export const nicknameEquivalent = (a: string, b: string) => a === b || Boolean(NICK.get(a)?.has(b));

// ---------------------------------------------------------------- Fellegi-Sunter scoring
export interface PersonKeys {
  email?: string;
  firstName?: string;
  lastName?: string;
  company?: string;
  phone?: string;
  mobile?: string;
  website?: string;
  city?: string;
  domain?: string;
}
export interface OrgKeys {
  name?: string;
  domain?: string;
  website?: string;
  city?: string;
}

export type Level = "exact" | "nickname" | "phonetic" | "similar" | "initial" | "different" | "missing";
export interface Contribution {
  field: string;
  level: Level;
  /** log2(m/u); 0 when missing */
  weight: number;
}
export interface MatchScore {
  score: number;
  /** sum of weights (log2 odds before the prior) */
  weight: number;
  contributions: Contribution[];
  /** an identity anchor is present (required for auto-link) */
  anchor: boolean;
}
export type Band = "auto" | "review" | "new";

const w = (m: number, u: number) => Math.log2(m / u);
/** m/u probabilities per comparison level [A: placeholders, tune on labelled pairs]. */
export const PERSON_WEIGHTS = {
  email: { exact: w(0.97, 0.00002), different: w(0.08, 0.9999) },
  lastName: { exact: w(0.92, 0.002), phonetic: w(0.05, 0.004), different: w(0.02, 0.994) },
  firstName: {
    exact: w(0.88, 0.01),
    nickname: w(0.05, 0.003),
    phonetic: w(0.04, 0.006),
    initial: w(0.02, 0.02) + 1,
    different: w(0.0015, 0.99),
  },
  organization: { exact: w(0.85, 0.001), similar: w(0.1, 0.01), different: w(0.05, 0.989) },
  phone: { exact: w(0.6, 0.00005), different: w(0.2, 0.99) },
  city: { exact: w(0.7, 0.05), different: w(0.2, 0.95) },
  prior: -8,
} as const;
export const ORG_WEIGHTS = {
  name: { exact: w(0.75, 0.001), similar: w(0.15, 0.01), different: w(0.1, 0.99) },
  domain: { exact: w(0.85, 0.0002), different: w(0.1, 0.99) },
  city: { exact: w(0.5, 0.05), different: w(0.4, 0.9) },
  prior: -6,
} as const;

const squash = (x: number) => 1 / (1 + 2 ** -x);
const round = (x: number) => Math.round(x * 1000) / 1000;

function cmpName(a: string, b: string, kind: "first" | "last"): Level {
  if (!a || !b) return "missing";
  if (a === b) return "exact";
  if (kind === "first") {
    if (nicknameEquivalent(a, b)) return "nickname";
    // "hans peter" vs "peter": one name's parts are contained in the other's
    const ta = a.split(/[\s-]+/);
    const tb = b.split(/[\s-]+/);
    if ((ta.length > 1 || tb.length > 1) && (ta.every((x) => tb.includes(x)) || tb.every((x) => ta.includes(x))))
      return "nickname";
    const ia = a.replace(/\.$/, "");
    const ib = b.replace(/\.$/, "");
    if ((ia.length === 1 && ib.startsWith(ia)) || (ib.length === 1 && ia.startsWith(ib))) return "initial";
  }
  const ka = koelner(a);
  const ma = metaphone(a);
  if ((ka && ka === koelner(b)) || (ma && ma === metaphone(b)) || jaroWinkler(a, b) >= 0.92) return "phonetic";
  return "different";
}

function cmpCompany(a: string, b: string, la = "", lb = ""): Level {
  if (!a || !b) return "missing";
  // same core name, different legal form (Müller GmbH vs Müller AG) are different entities
  if (a === b) return la && lb && la !== lb ? "similar" : "exact";
  if (trigram(a, b) >= 0.5 || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a))))
    return "similar";
  return "different";
}

const contrib = (field: string, level: Level, table: Partial<Record<Level, number>>): Contribution => ({
  field,
  level,
  weight: level === "missing" ? 0 : round(table[level] ?? 0),
});

export function scorePerson(a: PersonKeys, b: PersonKeys): MatchScore {
  const c: Contribution[] = [];
  const ea = normEmailCanonical(a.email);
  const eb = normEmailCanonical(b.email);
  const email: Level = !ea || !eb ? "missing" : ea === eb ? "exact" : "different";
  c.push(contrib("email", email, PERSON_WEIGHTS.email));
  const last = cmpName(normName(a.lastName), normName(b.lastName), "last");
  c.push(contrib("lastName", last, PERSON_WEIGHTS.lastName));
  const first = cmpName(normName(a.firstName), normName(b.firstName), "first");
  c.push(contrib("firstName", first, PERSON_WEIGHTS.firstName));
  // Company name and domain are correlated evidence of the same organization: take the stronger.
  const company = cmpCompany(
    normCompany(a.company),
    normCompany(b.company),
    legalForm(a.company),
    legalForm(b.company),
  );
  const da = a.domain ?? orgDomain(a);
  const db = b.domain ?? orgDomain(b);
  const domain: Level = !da || !db ? "missing" : da === db ? "exact" : "different";
  let orgLevel: Level = "missing";
  if (company === "exact" || domain === "exact") orgLevel = "exact";
  else if (company === "similar") orgLevel = "similar";
  else if (company === "different" || domain === "different") orgLevel = "different";
  c.push({
    ...contrib("organization", orgLevel, PERSON_WEIGHTS.organization),
    field: domain === "exact" && company !== "exact" ? "organization(domain)" : "organization",
  });
  const pa = [e164(a.phone), e164(a.mobile)].filter(Boolean);
  const pb = [e164(b.phone), e164(b.mobile)].filter(Boolean);
  const phone: Level = !pa.length || !pb.length ? "missing" : pa.some((x) => pb.includes(x)) ? "exact" : "different";
  c.push(contrib("phone", phone, PERSON_WEIGHTS.phone));
  const ca = normName(a.city);
  const cb = normName(b.city);
  c.push(contrib("city", !ca || !cb ? "missing" : ca === cb ? "exact" : "different", PERSON_WEIGHTS.city));
  const weight = round(c.reduce((s, x) => s + x.weight, 0));
  // a role mailbox (info@, sales@) or a shared switchboard number identifies a company, not a
  // person; and no anchor holds when a name disagrees outright
  const nameVeto = last === "different" || first === "different";
  const personalEmail = email === "exact" && !isRoleMailbox(ea);
  const firstOk = first === "exact" || first === "nickname";
  const phoneAnchor = phone === "exact" && (last === "exact" || (last === "phonetic" && firstOk));
  const anchor = !nameVeto && (personalEmail || phoneAnchor || (last === "exact" && firstOk && orgLevel === "exact"));
  return { score: round(squash(weight + PERSON_WEIGHTS.prior)), weight, contributions: c, anchor };
}

export function scoreOrg(a: OrgKeys, b: OrgKeys): MatchScore {
  const c: Contribution[] = [];
  const name = cmpCompany(normCompany(a.name), normCompany(b.name), legalForm(a.name), legalForm(b.name));
  c.push(contrib("name", name, ORG_WEIGHTS.name));
  const da = a.domain || domainOf(a.website);
  const db = b.domain || domainOf(b.website);
  const domain: Level = !da || !db ? "missing" : da === db ? "exact" : "different";
  c.push(contrib("domain", domain, ORG_WEIGHTS.domain));
  const ca = normName(a.city);
  const cb = normName(b.city);
  c.push(contrib("city", !ca || !cb ? "missing" : ca === cb ? "exact" : "different", ORG_WEIGHTS.city));
  const weight = round(c.reduce((s, x) => s + x.weight, 0));
  // a bare name is no anchor (many "Schmidt GmbH"): a domain, or name + city
  const city = c[2]!.level;
  return {
    score: round(squash(weight + ORG_WEIGHTS.prior)),
    weight,
    contributions: c,
    anchor: domain === "exact" || (name === "exact" && city === "exact" && domain !== "different"),
  };
}

const ROLE_LOCAL =
  /^(info|sales|vertrieb|kontakt|contact|office|mail|hello|hallo|service|support|einkauf|purchasing|marketing|team|post|zentrale|reception|empfang|admin|noreply|no-reply)$/;
/** shared mailboxes that do not identify a person */
export const isRoleMailbox = (canonicalEmail: string) => ROLE_LOCAL.test(canonicalEmail.split("@")[0] ?? "");

export const DEFAULT_THRESHOLDS: ErThresholds = { auto: 0.92, review: 0.7 };

/** ADR-011 bands. Auto-link also needs an identity anchor; without one a high score is only a review. */
export function band(s: Pick<MatchScore, "score" | "anchor">, t: ErThresholds = DEFAULT_THRESHOLDS): Band {
  if (s.score >= t.auto && s.anchor) return "auto";
  if (s.score >= t.review) return "review";
  return "new";
}

/** Short, PII-free explanation, e.g. "0.97: email=exact(+15.6) lastName=exact(+8.8)". */
export const explain = (s: MatchScore) =>
  `${s.score.toFixed(3)}: ${s.contributions
    .filter((c) => c.level !== "missing")
    .map((c) => `${c.field}=${c.level}(${c.weight >= 0 ? "+" : ""}${c.weight.toFixed(1)})`)
    .join(" ")}`;

/** Blocking keys for local candidate lookup (match_key table). */
export function blockingKeys(p: PersonKeys): string[] {
  const keys = new Set<string>();
  const e = normEmailCanonical(p.email);
  if (e.includes("@")) keys.add(`email:${e}`);
  for (const ph of [e164(p.phone), e164(p.mobile)]) if (ph) keys.add(`phone:${ph}`);
  const ln = normName(p.lastName);
  const org = normCompany(p.company).split(" ")[0] || orgDomain(p);
  if (ln) {
    const k = koelner(ln);
    const m = metaphone(ln);
    if (org) {
      if (k) keys.add(`kln:${k}|${org}`);
      if (m) keys.add(`mln:${m}|${org}`);
    }
    const fn = normName(p.firstName);
    if (fn && k) keys.add(`kname:${k}|${koelner(fn)}`);
  }
  const d = orgDomain(p);
  if (d && ln) keys.add(`dom:${d}|${koelner(ln)}`);
  return [...keys];
}
