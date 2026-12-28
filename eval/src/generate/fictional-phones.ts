// Phone numbers for the published eval cards that cannot ring a real line.
//
// 1. Where a regulator reserves numbers for films, books and other media, the cards use only those
//    ranges (RESERVED, with the source of each range).
// 2. Other countries get numbers whose leading digits are outside every range that the national
//    numbering plan allocates, according to the libphonenumber metadata: no valid number of any
//    length starts with these digits (FALLBACK). The number has the normal length of the country,
//    so it looks real to a reader, but it is not assigned to anybody.
// eval.test.ts checks every phone number of every dataset against these two rules.
import { getCountryCallingCode, parsePhoneNumberFromString, type CountryCode } from "libphonenumber-js/max";

export type PhoneKind = "fixed" | "mobile";

/** A reserved block: national significant number = prefix + `free` digits. */
interface Block {
  prefix: string;
  free: number;
}

interface Reserved {
  fixed: Block[];
  mobile: Block[];
  source: string;
}

const NANP: Reserved = {
  // NPA-555-0100 to NPA-555-0199 with any area code; the area code is kept from the card.
  fixed: [],
  mobile: [],
  source: "NANPA: 555-0100 to 555-0199 are reserved for fictitious use (any area code)",
};

export const RESERVED: Partial<Record<CountryCode, Reserved>> = {
  US: NANP,
  CA: NANP,
  GB: {
    fixed: [
      { prefix: "2079460", free: 3 },
      ...["113", "114", "115", "116", "117", "118", "121", "131", "141", "151", "161"].map((a) => ({
        prefix: `${a}4960`,
        free: 3,
      })),
      { prefix: "1914980", free: 3 },
      { prefix: "1632960", free: 3 },
    ],
    mobile: [{ prefix: "7700900", free: 3 }],
    source:
      "Ofcom, Telephone numbers for use in TV and radio drama programmes " +
      "(https://www.ofcom.org.uk/phones-and-broadband/phone-numbers/numbers-for-drama)",
  },
  DE: {
    fixed: ["3023125", "6990009", "4066969", "2214710", "8999998"].map((prefix) => ({ prefix, free: 3 })),
    mobile: [
      { prefix: "17139200", free: 2 },
      { prefix: "176040690", free: 2 },
    ],
    source:
      "Bundesnetzagentur, Mitteilung 148/2021, Rufnummern für Medienproduktionen (Drama Numbers), " +
      "Amtsblatt 07/2021 of 14 April 2021",
  },
  FR: {
    fixed: ["19900", "26191", "35301", "46571", "53649"].map((prefix) => ({ prefix, free: 4 })),
    mobile: [{ prefix: "63998", free: 4 }],
    source:
      "Arcep, Plan national de numérotation (decision 2018-0881, version of 1 January 2026), " +
      "numéros pour œuvres audiovisuelles: 01 99 00, 02 61 91, 03 53 01, 04 65 71, 05 36 49, 06 39 98",
  },
  IE: {
    fixed: [{ prefix: "20", free: 7 }],
    mobile: [{ prefix: "890110", free: 3 }],
    source:
      "ComReg 15/136R3, Numbering Conditions of Use and Application Process: 020 reserved for drama, " +
      "089 011 0000 to 089 011 0999 reserved for drama",
  },
  AU: {
    fixed: ["2", "3", "7", "8"].flatMap((a) => [
      { prefix: `${a}5550`, free: 4 },
      { prefix: `${a}7010`, free: 4 },
    ]),
    mobile: [{ prefix: "491570006", free: 0 }],
    source:
      "ACMA, Phone numbers for use in TV shows, films and creative works " +
      "(https://www.acma.gov.au/phone-numbers-use-tv-shows-films-and-creative-works)",
  },
};

/** Unallocated leading digits (national significant number), the usual length and the print grouping. */
interface Fallback {
  fixed: string;
  mobile: string;
  len: number;
  groups: number[];
  /** national trunk prefix printed before the number ("" when the country has none) */
  trunk: string;
}

export const FALLBACK: Partial<Record<CountryCode, Fallback>> = {
  AT: { fixed: "20", mobile: "23", len: 9, groups: [2, 3, 4], trunk: "0" },
  CH: { fixed: "20", mobile: "25", len: 9, groups: [2, 3, 2, 2], trunk: "0" },
  IT: { fixed: "20", mobile: "21", len: 10, groups: [3, 3, 4], trunk: "" },
  PL: { fixed: "20", mobile: "27", len: 9, groups: [3, 3, 3], trunk: "" },
  CN: { fixed: "26", mobile: "30", len: 11, groups: [3, 4, 4], trunk: "" },
  JP: { fixed: "40", mobile: "81", len: 10, groups: [2, 4, 4], trunk: "0" },
  ES: { fixed: "20", mobile: "21", len: 9, groups: [3, 3, 3], trunk: "" },
  NL: { fixed: "21", mobile: "60", len: 9, groups: [2, 3, 4], trunk: "0" },
  RU: { fixed: "20", mobile: "21", len: 10, groups: [3, 3, 2, 2], trunk: "8" },
  NO: { fixed: "20", mobile: "25", len: 8, groups: [2, 2, 2, 2], trunk: "" },
  SE: { fixed: "71", mobile: "71", len: 9, groups: [2, 3, 2, 2], trunk: "0" },
  AE: { fixed: "20", mobile: "21", len: 9, groups: [2, 3, 4], trunk: "0" },
  CZ: { fixed: "30", mobile: "40", len: 9, groups: [3, 3, 3], trunk: "" },
  BE: { fixed: "20", mobile: "40", len: 9, groups: [3, 2, 2, 2], trunk: "0" },
  PT: { fixed: "20", mobile: "31", len: 9, groups: [3, 3, 3], trunk: "" },
  GR: { fixed: "20", mobile: "29", len: 10, groups: [3, 3, 4], trunk: "" },
  DK: { fixed: "83", mobile: "84", len: 8, groups: [2, 2, 2, 2], trunk: "" },
  MX: { fixed: "21", mobile: "25", len: 10, groups: [3, 3, 4], trunk: "" },
  IN: { fixed: "39", mobile: "50", len: 10, groups: [2, 4, 4], trunk: "0" },
  FI: { fixed: "72", mobile: "74", len: 9, groups: [2, 3, 4], trunk: "0" },
};

/** Deterministic digits from a seed text (FNV-1a), so a card keeps its number between runs. */
function digitsFrom(seed: string, n: number): string {
  let h = 0x811c9dc5;
  let out = "";
  for (let i = 0; out.length < n; i++) {
    for (const ch of `${seed}#${i}`) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    out += String(h % 100000).padStart(5, "0");
  }
  return out.slice(0, n);
}

export interface FictionalPhone {
  e164: string;
  national: string;
  international: string;
}

/**
 * A fictional number for country `cc`. `seed` picks the block and the free digits; `nanpArea`
 * keeps a US/CA area code. For the UK, `gbArea` picks the drama block of that area code when one exists.
 */
export function fictionalPhone(
  cc: string,
  kind: PhoneKind,
  seed: string,
  opts: { nanpArea?: string; gbArea?: string } = {},
): FictionalPhone {
  const code = cc as CountryCode;
  if (code === "US" || code === "CA") {
    const nsn = `${opts.nanpArea ?? "312"}55501${digitsFrom(seed, 2)}`;
    return format(`+1${nsn}`);
  }
  const r = RESERVED[code];
  if (r) {
    const blocks = kind === "mobile" ? r.mobile : r.fixed;
    const own = opts.gbArea ? blocks.filter((b) => b.prefix.startsWith(opts.gbArea!)) : [];
    const pool = own.length ? own : blocks;
    const b = pool[Number(digitsFrom(seed + "/block", 4)) % pool.length]!;
    return format(`+${getCountryCallingCode(code)}${b.prefix}${digitsFrom(seed, b.free)}`);
  }
  const f = FALLBACK[code];
  if (!f) throw new Error(`no fictional phone rule for ${cc}`);
  const prefix = kind === "mobile" ? f.mobile : f.fixed;
  return format(`+${getCountryCallingCode(code)}${prefix}${digitsFrom(seed, f.len - prefix.length)}`);
}

/** National and international print forms. Unallocated numbers are grouped by hand. */
export function format(e164: string): FictionalPhone {
  const p = parsePhoneNumberFromString(e164);
  if (!p) throw new Error(`unparsable ${e164}`);
  const cc = p.country ?? countryOf(e164);
  const f = cc ? FALLBACK[cc] : undefined;
  if (f && !RESERVED[cc!]) {
    const nsn = p.nationalNumber as string;
    const parts: string[] = [];
    let i = 0;
    for (const g of f.groups) {
      parts.push(nsn.slice(i, i + g));
      i += g;
    }
    if (i < nsn.length) parts[parts.length - 1] += nsn.slice(i);
    const grouped = parts.filter(Boolean).join(" ");
    const national = f.trunk === "8" ? `8 ${grouped}` : `${f.trunk}${grouped}`;
    return { e164, national, international: `+${p.countryCallingCode} ${grouped}` };
  }
  return { e164, national: p.formatNational(), international: p.formatInternational() };
}

function countryOf(e164: string): CountryCode | undefined {
  const all = new Set<string>([...Object.keys(RESERVED), ...Object.keys(FALLBACK)]);
  const hits = [...all].filter((cc) => e164.startsWith(`+${getCountryCallingCode(cc as CountryCode)}`));
  // Longest calling code wins (+351 before +35x, +971 before +97x).
  return hits.sort(
    (a, b) => getCountryCallingCode(b as CountryCode).length - getCountryCallingCode(a as CountryCode).length,
  )[0] as CountryCode | undefined;
}

/**
 * Why `e164` cannot reach a real line, or null when it might. Used by the dataset test: every
 * printed and labelled number must have a reason.
 */
export function fictionalReason(e164: string): string | null {
  if (/^\+1\d{3}55501\d{2}$/.test(e164)) return "NANP 555-01xx";
  const cc = countryOf(e164);
  if (!cc) return null;
  const nsn = e164.slice(1 + getCountryCallingCode(cc).length);
  const r = RESERVED[cc];
  if (r) {
    const b = [...r.fixed, ...r.mobile].find(
      (x) => nsn.startsWith(x.prefix) && nsn.length === x.prefix.length + x.free,
    );
    return b ? `${cc} reserved ${b.prefix}` : null;
  }
  const f = FALLBACK[cc];
  if (!f) return null;
  const prefix = [f.fixed, f.mobile].find((x) => nsn.startsWith(x));
  const p = parsePhoneNumberFromString(e164);
  return prefix && p && !p.isValid() ? `${cc} unallocated ${prefix}` : null;
}
