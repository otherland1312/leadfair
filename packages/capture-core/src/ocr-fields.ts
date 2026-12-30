// @relation(US-203b, REQ-F-036, scope=file)
// On-device card text -> provisional fields. Platform OCR (ML Kit / Apple Vision)
// gives lines with their box height; this parser picks name, company, e-mail, phone, website and
// job title with plain rules. The result is marked provisional on the device and is replaced or
// offered for correction once the server extraction answers. The server pipeline stays
// the authority; this only has to be good enough to greet the visitor by name in a dead hall.

export interface TextLine {
  text: string;
  /** box height in px (bigger type = more likely the name); optional */
  h?: number;
  y?: number;
}

export interface ProvisionalFields {
  firstName?: string;
  lastName?: string;
  company?: string;
  email?: string;
  phone?: string;
  website?: string;
  jobTitle?: string;
}

const LEGAL = [
  "gmbh & co\\.? kg",
  "g\\.?m\\.?b\\.?h\\.?",
  "ag",
  "se",
  "kg",
  "ohg",
  "ug",
  "e\\.?k\\.?",
  "ltd\\.?",
  "limited",
  "inc\\.?",
  "llc",
  "plc",
  "corp\\.?",
  "corporation",
  "co\\.?",
  "sarl",
  "s\\.?a\\.?r\\.?l\\.?",
  "sas",
  "s\\.?a\\.?",
  "s\\.?p\\.?a\\.?",
  "spa",
  "s\\.?r\\.?l\\.?",
  "srl",
  "sp\\.? z o\\.?o\\.?",
  "b\\.?v\\.?",
  "n\\.?v\\.?",
  "ab",
  "oy",
  "aps",
  "a/s",
  "as",
  "kft",
  "s\\.?l\\.?",
];
const LEGAL_RE = new RegExp(`(^|[\\s,])(${LEGAL.join("|")})\\s*$`, "i");
const LEGAL_ANY_RE = new RegExp(`(^|[\\s,])(${LEGAL.join("|")})([\\s,]|$)`, "i");

/** Words that make a line a job title or department, never a name (DE, EN, FR, IT, PL, ES). */
const TITLE_WORDS =
  /\b(manager(in)?|leiter(in)?|director|direktor(in)?|head|chief|officer|ceo|cto|cfo|coo|cmo|vp|president|founder|owner|partner|engineer|ingenieur(in)?|ingénieur|consultant|berater(in)?|sales|vertrieb|einkauf|marketing|purchasing|procurement|abteilung|department|division|geschäftsführer(in)?|gesch\.?f\.?|vorstand|prokurist(in)?|referent(in)?|assistent(in)?|assistant|specialist|spezialist(in)?|developer|entwickler(in)?|designer|architect|technician|techniker(in)?|account|key|business|development|product|produkt\w*|project|projekt\w*|responsabile|responsable|directeur|directrice|kierownik|dyrektor|acquisti|achats|commercial|qualität\w*|quality|logistik|logistics|operations|service|support|team|unit|bereich|innendienst|außendienst|export|import|strategy|einkäufer(in)?|buyer|analyst|research|forschung|personal|hr|recruiting|technik|technical|technische[rn]?)\b/i;

const ADDRESS_WORDS =
  /\b(str\.?|straße|strasse|street|st\.|road|rd\.|avenue|ave\.?|allee|weg|platz|gasse|ring|damm|via|viale|rue|ulica|ul\.|hall|halle|booth|stand|messe|postfach|p\.?o\.? box|germany|deutschland|austria|österreich|schweiz|switzerland|france|italia|italy|polska|poland|united kingdom|usa|united states)\b/i;

const PARTICLES = new Set([
  "van",
  "von",
  "de",
  "der",
  "den",
  "di",
  "da",
  "du",
  "del",
  "della",
  "le",
  "la",
  "zu",
  "ten",
  "ter",
  "dos",
  "das",
  "y",
]);
const HONORIFICS =
  /^(dr\.?|prof\.?|dipl\.?[-\s]?(ing|kfm|inf|oec|wirt)?\.?(\s*\(fh\))?|ing\.?|mag\.?|mr\.?|mrs\.?|ms\.?|herr|frau|m\.|mme\.?|sig\.?|dott\.?|mgr|inż\.?|b\.?sc\.?|m\.?sc\.?|mba|phd)(?=\s|$)\s*/i;

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const WEB_RE = /\b((https?:\/\/)?(www[.,])?[a-z0-9-]+([.,][a-z0-9-]+)*[.,][a-z]{2,}(\/\S*)?)\b/i;

/** Typical OCR confusions inside a word of letters. */
function fixLetters(w: string): string {
  if (!/[A-Za-zÀ-ž]/.test(w)) return w;
  return w
    .replace(/0/g, "O")
    .replace(/1(?=[a-zà-ž])/g, "l")
    .replace(/5(?=[a-zà-ž])/g, "S");
}

function titleCase(w: string): string {
  if (w !== w.toUpperCase() || w.length < 2) return w;
  return w.toLowerCase().replace(/(^|[-'’])([a-zà-ž])/g, (_, p: string, c: string) => p + c.toUpperCase());
}

function cleanEmail(line: string): string | undefined {
  const fixed = line.replace(/\s*@\s*/g, "@").replace(/(@[^\s,]+),(?=[a-z]{2,}\b)/gi, "$1.");
  const m = EMAIL_RE.exec(fixed);
  return m ? m[0].replace(/[.,]$/, "").toLowerCase() : undefined;
}

function cleanPhone(line: string): string | undefined {
  const fixed = line.replace(/[Oo](?=\d)|(?<=\d)[Oo]/g, "0");
  const m = /(\+?\(?\d[\d\s()./-]{6,}\d)/.exec(fixed);
  if (!m) return undefined;
  const digits = m[1]!.replace(/\D/g, "");
  return digits.length >= 7 && digits.length <= 15 ? m[1]!.trim() : undefined;
}

function looksLikeName(text: string): string[] | null {
  let t = text.trim();
  while (HONORIFICS.test(t)) t = t.replace(HONORIFICS, "").trim();
  if (!t || /[@\d:/|]/.test(t.replace(/0/g, "O"))) return null;
  if (TITLE_WORDS.test(t) || ADDRESS_WORDS.test(t) || LEGAL_ANY_RE.test(t)) return null;
  const words = t.split(/\s+/).map((w) => titleCase(fixLetters(w.replace(/[,;]$/, ""))));
  if (words.length < 2 || words.length > 4) return null;
  for (const w of words) {
    if (PARTICLES.has(w.toLowerCase())) continue;
    if (!/^[A-ZÀ-ÞŁŚŻŹĆŃÓ][a-zà-ÿßłśżźćńóęą'’-]*\.?$/.test(w)) return null;
    if (w.length === 1) return null;
  }
  return words;
}

function norm(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/ß/g, "ss");
}

/** Parse the OCR lines of one card. */
export function parseCardText(input: readonly TextLine[] | string): ProvisionalFields {
  const lines: TextLine[] = (typeof input === "string" ? input.split(/\n/).map((text) => ({ text })) : [...input])
    .map((l) => ({ ...l, text: l.text.trim() }))
    .filter((l) => l.text.length > 0);
  const out: ProvisionalFields = {};
  const used = new Set<number>();

  lines.forEach((l, i) => {
    if (!out.email) {
      const e = cleanEmail(l.text);
      if (e) {
        out.email = e;
        used.add(i);
        return;
      }
    }
  });
  lines.forEach((l, i) => {
    if (used.has(i)) return;
    if (
      !out.website &&
      /www|https?:|[.,][a-z]{2,}$/i.test(l.text) &&
      !/@/.test(l.text) &&
      !/\s{1}\S+\s\S+\s/.test(l.text.replace(/^(web|www|w|url)[:.]?\s*/i, ""))
    ) {
      const m = WEB_RE.exec(l.text.replace(/^(web|url|w)[:.]?\s+/i, ""));
      if (m && /[.,]/.test(m[1]!)) {
        out.website = m[1]!.replace(/,/g, ".").toLowerCase();
        used.add(i);
        return;
      }
    }
    if (!out.phone && /\d{3}/.test(l.text)) {
      const p = cleanPhone(l.text);
      if (p && !/\b\d{4,5}\s+[A-ZÀ-Þ][a-zà-ÿ]/.test(l.text)) {
        out.phone = p;
        used.add(i);
      }
    }
  });

  const domainStem = out.email
    ? norm(out.email.split("@")[1]!.split(".")[0]!).split(/[-_]/)
    : out.website
      ? norm(out.website.replace(/^(https?:\/\/)?(www\.)?/, "").split(".")[0]!).split(/[-_]/)
      : [];
  const local = out.email ? norm(out.email.split("@")[0]!) : "";

  // company: a legal form, else the line that shares the e-mail domain's stem
  let companyIdx = lines.findIndex(
    (l, i) =>
      !used.has(i) &&
      LEGAL_RE.test(l.text.replace(/[.,]\s*$/, (m) => (m.trim() === "." ? "." : ""))) &&
      !TITLE_WORDS.test(l.text.replace(LEGAL_ANY_RE, " ")),
  );
  if (companyIdx < 0)
    companyIdx = lines.findIndex((l, i) => !used.has(i) && LEGAL_ANY_RE.test(l.text) && !/@|\d{3}/.test(l.text));
  if (companyIdx < 0 && domainStem.length) {
    companyIdx = lines.findIndex((l, i) => {
      if (used.has(i) || /[@\d]/.test(l.text) || TITLE_WORDS.test(l.text) || ADDRESS_WORDS.test(l.text)) return false;
      const words = norm(l.text)
        .split(/[^a-z]+/)
        .filter((w) => w.length >= 3);
      return words.some((w) =>
        domainStem.some((s) => s.length >= 3 && (s.startsWith(w.slice(0, 5)) || w.startsWith(s.slice(0, 5)))),
      );
    });
  }
  if (companyIdx >= 0) {
    out.company = lines[companyIdx]!.text.replace(/\s+/g, " ").replace(/^(firma|company)[:\s]+/i, "");
    used.add(companyIdx);
  }

  // name: candidates scored by e-mail match, type size, position
  const maxH = Math.max(0, ...lines.map((l) => l.h ?? 0));
  let best: { i: number; words: string[]; score: number } | null = null;
  lines.forEach((l, i) => {
    if (used.has(i)) return;
    const words = looksLikeName(l.text);
    if (!words) return;
    let score = 1 - i * 0.08;
    if (maxH > 0 && l.h) score += (l.h / maxH) * 0.8;
    const last = norm(words[words.length - 1]!);
    const first = norm(words[0]!);
    if (local && (local.includes(last) || (last.length > 3 && local.includes(last.slice(0, 4))))) score += 1.2;
    if (local && local.includes(first)) score += 0.5;
    if (
      domainStem.some(
        (s) =>
          s.length >= 4 &&
          norm(l.text)
            .replace(/[^a-z]/g, "")
            .includes(s),
      )
    )
      score -= 1.0;
    // a logo line repeating the company name is not a person
    const flat = norm(l.text).replace(/[^a-z]/g, "");
    if (
      out.company &&
      flat.length >= 4 &&
      norm(out.company)
        .replace(/[^a-z]/g, "")
        .includes(flat)
    )
      return;
    if (!best || score > best.score) best = { i, words, score };
  });
  const bestName = best as { i: number; words: string[]; score: number } | null;
  if (bestName) {
    const w = bestName.words;
    // particles belong to the last name: "Anna van Dijk" -> Anna | van Dijk
    let split = w.length - 1;
    while (split > 1 && PARTICLES.has(w[split - 1]!.toLowerCase())) split--;
    out.firstName = w.slice(0, split).join(" ");
    out.lastName = w.slice(split).join(" ");
    used.add(bestName.i);
    // job title: the next line with title words
    const next = lines.findIndex(
      (l, i) => i > bestName.i && !used.has(i) && TITLE_WORDS.test(l.text) && !/[@\d]/.test(l.text),
    );
    if (next >= 0 && next <= bestName.i + 2) out.jobTitle = lines[next]!.text;
  }
  return out;
}

/** "Anna Becker" / "Anna Becker · Kessler Antriebe" for toasts and list rows. */
export function displayLine(f: { firstName?: string | null; lastName?: string | null; company?: string | null }): {
  name: string | null;
  company: string | null;
} {
  const name = [f.firstName, f.lastName].filter(Boolean).join(" ").trim();
  return { name: name || null, company: f.company?.trim() || null };
}
