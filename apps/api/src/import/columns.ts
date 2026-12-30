// @relation(US-316-AC3, scope=file)
// Column mapping of an organiser export: which column holds the badge ID, the name, the
// company, … Guessed from the header names (DE/EN, the wording of LeadSuccess / Scan2Lead / DMAG-type
// exports) and remembered per organiser once the CRM admin confirms it.
import { sanitizeFields } from "@leadfair/badge";
import type { ContactFields } from "@leadfair/domain";

export const TARGETS = [
  "badgeId",
  "fullName",
  "salutation",
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "street",
  "zip",
  "city",
  "country",
  "website",
  "scannedAt",
] as const;
export type Target = (typeof TARGETS)[number];
/** column header -> target; columns not in the mapping are ignored */
export type Mapping = Partial<Record<Target, string>>;

/** Known organiser lead services: name shown + header words typical for their export. */
export const ORGANISERS = [
  {
    key: "leadsuccess",
    name: "LeadSuccess (convey)",
    hint: ["leadsuccess", "convey", "lead-id", "visitor id", "besucher-id"],
  },
  { key: "scan2lead", name: "Scan2Lead", hint: ["scan2lead", "scan id", "scan-id", "scanned at"] },
  { key: "dmag", name: "DMAG / Deutsche Messe", hint: ["dmag", "deutsche messe", "ticketnummer", "ticket number"] },
] as const;

export const organiserKey = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "other";

const norm = (h: string) =>
  h
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFKD")
    .replace(/[^a-z0-9]/g, "");

// order matters: the first target whose word list matches a header wins that header
const WORDS: [Target, string[]][] = [
  [
    "badgeId",
    [
      "badgeid",
      "badgenummer",
      "badgenr",
      "badgecode",
      "badge",
      "barcode",
      "barcodeid",
      "ticketid",
      "ticketnummer",
      "ticketnumber",
      "ticketcode",
      "ticket",
      "besucherid",
      "besuchernummer",
      "visitorid",
      "leadid",
      "scanid",
      "qrcode",
      "code",
      "registrierungsnummer",
      "registrationid",
      "registrationnumber",
      "attendeeid",
      "teilnehmerid",
      "teilnehmernummer",
      "pseudonymizationid",
    ],
  ],
  ["email", ["email", "emailadresse", "emailaddress", "mail", "mailadresse"]],
  ["firstName", ["vorname", "firstname", "givenname", "first"]],
  ["lastName", ["nachname", "lastname", "surname", "familyname", "familienname", "last"]],
  [
    "fullName",
    [
      "name",
      "fullname",
      "vollername",
      "kontakt",
      "contact",
      "contactname",
      "teilnehmer",
      "attendee",
      "attendeename",
      "besucher",
      "visitor",
      "visitorname",
    ],
  ],
  ["salutation", ["anrede", "salutation", "title", "titel"]],
  [
    "company",
    ["firma", "company", "unternehmen", "organisation", "organization", "firmenname", "companyname", "firma1"],
  ],
  ["jobTitle", ["position", "funktion", "jobtitle", "job", "berufsbezeichnung", "rolle", "role", "abteilungfunktion"]],
  ["mobile", ["mobil", "mobile", "handy", "mobiltelefon", "mobilenumber", "cell", "cellphone", "mobilnummer"]],
  ["phone", ["telefon", "phone", "tel", "telefonnummer", "phonenumber", "festnetz", "fon"]],
  ["street", ["strasse", "street", "adresse", "address", "anschrift", "strassehausnummer", "streetaddress"]],
  ["zip", ["plz", "zip", "postleitzahl", "postcode", "postalcode", "zipcode"]],
  ["city", ["ort", "stadt", "city", "town", "wohnort"]],
  ["country", ["land", "country", "staat", "countrycode", "laendercode"]],
  ["website", ["website", "web", "url", "homepage", "internet", "webseite"]],
  [
    "scannedAt",
    [
      "scandatum",
      "scanzeit",
      "scannedat",
      "scandate",
      "scantime",
      "erfasstam",
      "datum",
      "date",
      "zeitstempel",
      "timestamp",
    ],
  ],
];

/** A first guess of the mapping from the header names (exact word matches only, each header once). */
export function guessMapping(headers: readonly string[]): Mapping {
  const out: Mapping = {};
  const used = new Set<string>();
  // German exports: "Name" next to "Vorname" is the surname
  const bare = headers.find((x) => norm(x) === "name");
  const hasFirst = headers.some((x) => ["vorname", "firstname", "givenname"].includes(norm(x)));
  if (
    bare &&
    hasFirst &&
    !headers.some((x) => ["nachname", "lastname", "surname", "familyname", "familienname"].includes(norm(x)))
  ) {
    out.lastName = bare;
    used.add(bare);
  }
  // exact words first, then a header that starts with a word ("Telefon geschäftlich", "E-Mail privat")
  for (const pass of ["exact", "prefix"] as const) {
    for (const [target, words] of WORDS) {
      if (out[target]) continue;
      const h = headers.find(
        (x) =>
          !used.has(x) &&
          (pass === "exact"
            ? words.includes(norm(x))
            : words.some((w) => w.length >= 5 && norm(x).startsWith(w) && norm(x) !== w)),
      );
      if (h) {
        out[target] = h;
        used.add(h);
      }
    }
  }
  // a separate first + last name beats a full-name column
  if (out.firstName && out.lastName) delete out.fullName;
  return out;
}

/** Organiser a header row looks like (pre-selects the remembered mapping). */
export function detectOrganiser(headers: readonly string[], fileName: string): string | null {
  const hay = `${fileName} ${headers.join(" ")}`.toLowerCase();
  return ORGANISERS.find((o) => o.hint.some((w) => hay.includes(w)))?.key ?? null;
}

/** Keep only mapping entries that name a header of this file (a remembered mapping can be stale). */
export function applicableMapping(m: Mapping, headers: readonly string[]): Mapping {
  const set = new Set(headers);
  return Object.fromEntries(
    Object.entries(m).filter(
      ([k, h]) => (TARGETS as readonly string[]).includes(k) && typeof h === "string" && set.has(h),
    ),
  ) as Mapping;
}

export interface RowValues {
  badgeId: string | null;
  contact: ContactFields;
  /** an e-mail the file had but that is not an address (left out, said in the result) */
  badEmail: string | null;
  /** ISO time of the organiser's scan, when the file has it */
  scannedAt?: string;
  /** the badge ID came out of Excel in exponent form (digits lost) */
  badgeShortened?: boolean;
}

const SALUTATION = /^(herr|frau|hr\.?|fr\.?|mr\.?|mrs\.?|ms\.?|divers)$/i;
const TITLE = /^(dr\.?|prof\.?|med\.?|rer\.?|nat\.?|phil\.?|dipl\.?-?\w*\.?|ing\.?|mag\.?|mba|msc|bsc|ph\.?d\.?)$/i;
const PARTICLE = /^(von|van|vom|zu|zur|de|del|der|den|di|da|le|la)$/i;

/** "Prof. Dr. Hans-Peter von Weizsäcker" -> Hans-Peter / von Weizsäcker (titles dropped, particles kept with the surname) */
export function splitName(full: string): { firstName: string; lastName: string } {
  if (full.includes(",")) {
    const [l, f] = full.split(",", 2);
    return {
      lastName: l!.trim(),
      firstName: (f ?? "")
        .split(/\s+/)
        .filter((w) => w && !SALUTATION.test(w) && !TITLE.test(w))
        .join(" "),
    };
  }
  const words = full.split(/\s+/).filter((w) => w && !SALUTATION.test(w) && !TITLE.test(w));
  if (words.length <= 1) return { firstName: "", lastName: words[0] ?? "" };
  let i = words.length - 1;
  while (i > 1 && PARTICLE.test(words[i - 1]!)) i--;
  return { firstName: words.slice(0, i).join(" "), lastName: words.slice(i).join(" ") };
}

/** a value a spreadsheet would run as a formula is stored without its trigger */
const defuse = (v: string) =>
  v
    .replace(/^[=@]+/, "")
    .replace(/^[+-](?=[^\d\s(])/, "")
    .trim();

/** "12.04.2027 10:15", "2027-04-12T10:15", "12/04/2027" -> ISO, else undefined */
export function parseScanTime(v: string): string | undefined {
  const s = v.trim();
  if (!s) return undefined;
  let m =
    /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s) ??
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  let d: Date | null = null;
  if (m) d = new Date(Date.UTC(+m[3]!, +m[2]! - 1, +m[1]!, +(m[4] ?? 12), +(m[5] ?? 0), +(m[6] ?? 0)));
  else if ((m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(s)))
    d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 12), +(m[5] ?? 0), +(m[6] ?? 0)));
  if (!d || Number.isNaN(d.getTime())) return undefined;
  const y = d.getUTCFullYear();
  return y >= 2000 && y <= 2100 ? d.toISOString() : undefined;
}

/** The values of one file row under a mapping, sanitised like every provider value. */
export function rowValues(headers: readonly string[], cells: readonly string[], m: Mapping): RowValues {
  const at = (t: Target) => {
    const h = m[t];
    if (!h) return "";
    const i = headers.indexOf(h);
    return i >= 0 ? (cells[i] ?? "").trim() : "";
  };
  let firstName = at("firstName");
  let lastName = at("lastName");
  const full = at("fullName");
  if (full && !firstName && !lastName) ({ firstName, lastName } = splitName(full));
  else if (full && firstName && !lastName) {
    // first name and a full-name column: the surname is the full name without the first name
    const rest = full.toLowerCase().startsWith(firstName.toLowerCase())
      ? full.slice(firstName.length).trim()
      : splitName(full).lastName;
    lastName = rest || lastName;
  }
  firstName = firstName
    .split(/\s+/)
    .filter((w) => w && !TITLE.test(w))
    .join(" ");
  const raw: Record<string, string> = {
    firstName,
    lastName,
    email: at("email"),
    company: at("company"),
    jobTitle: at("jobTitle"),
    phone: at("phone"),
    mobile: at("mobile"),
    street: at("street"),
    zip: at("zip"),
    city: at("city"),
    country: at("country"),
    website: at("website"),
  };
  for (const k of Object.keys(raw)) raw[k] = defuse(raw[k]!);
  if (raw.website && !/^https?:\/\//i.test(raw.website) && /^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(raw.website))
    raw.website = `https://${raw.website}`;
  // a German postcode that a spreadsheet stored as a number lost its leading zero (01067 -> 1067)
  if (/^\d{4}$/.test(raw.zip ?? "") && /^(de|deu|deutschland|germany)$/i.test(raw.country ?? ""))
    raw.zip = `0${raw.zip}`;
  const contact = sanitizeFields(raw);
  const badEmail = raw.email && !contact.email ? raw.email.slice(0, 80) : null;
  const badgeRaw = at("badgeId").replace(/\s+/g, "").slice(0, 200);
  const badgeId = badgeRaw || null;
  const scannedAt = parseScanTime(at("scannedAt"));
  return {
    badgeId,
    contact,
    badEmail,
    ...(scannedAt ? { scannedAt } : {}),
    ...(/^\d+(?:[.,]\d+)?e\+\d+$/i.test(badgeRaw) ? { badgeShortened: true } : {}),
  };
}
