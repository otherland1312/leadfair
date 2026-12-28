// Person name splitting (SPEC-08 step 4): honorifics/academic titles, given/family name, particles,
// "FAMILY, Given" and all-caps family names, CJK family-name-first order.

export interface NameParts {
  honorific?: string;
  givenName?: string;
  familyName?: string;
}

// Academic and honorific prefixes as printed (DE/AT/CH, EN, FR, IT, PL). Order matters: longer first.
const HONORIFICS = [
  "Prof. Dr.-Ing.",
  "Prof. Dr.",
  "Dr.-Ing.",
  "Dr. rer. nat.",
  "Dr. med.",
  "Dipl.-Ing.",
  "Dipl.-Kfm.",
  "Dipl.-Inf.",
  "Dipl.-Wirt.-Ing.",
  "Mag.",
  "DI",
  "Ing.",
  "Prof.",
  "Dr.",
  "Prof",
  "Dr",
  "Dott.ssa",
  "Dott.",
  "dott.ssa",
  "dott.",
  "Avv.",
  "avv.",
  "Arch.",
  "arch.",
  "Geom.",
  "ing.",
  "prof.",
  "dr hab.",
  "dr inż.",
  "mgr inż.",
  "mgr",
  "inż.",
  "dr",
  // Courtesy titles. Not "M." (an initial) and not "Pan"/"Pani" (also a family name).
  "Herr",
  "Frau",
  "Mr.",
  "Mr",
  "Mrs.",
  "Mrs",
  "Ms.",
  "Ms",
  "Mx.",
  "Sir",
  "Dame",
  "Mme",
  "Mlle",
  "Sig.ra",
  "Sig.",
];
const SUFFIXES =
  /,?\s+(?:M\.?Sc\.?|B\.?Sc\.?|MBA|Ph\.?D\.?|M\.?A\.?|B\.?A\.?|LL\.?M\.?|Jr\.?|Sr\.?|II|III|PMP|CFA|CPA)$/;
const PARTICLES = new Set([
  "von",
  "van",
  "de",
  "der",
  "den",
  "di",
  "da",
  "del",
  "della",
  "du",
  "des",
  "le",
  "la",
  "zu",
  "zur",
  "vom",
  "ten",
  "ter",
  "dos",
  "das",
  "af",
  "av",
]);
// Chinese compound family names (two characters); single-character family names are the default.
const CN_COMPOUND = new Set([
  "欧阳",
  "司马",
  "上官",
  "诸葛",
  "东方",
  "皇甫",
  "尉迟",
  "公孙",
  "慕容",
  "长孙",
  "夏侯",
  "轩辕",
  "令狐",
  "宇文",
  "司徒",
  "端木",
]);

const HAN = /\p{Script=Han}/u;
const KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const isCjk = (s: string) => HAN.test(s) || KANA.test(s);

/** All-caps token -> title case ("MÜLLER" -> "Müller", "LEROY-DUPONT" -> "Leroy-Dupont"); others unchanged. */
export function titleCaseToken(t: string): string {
  if (t.length <= 1 || t !== t.toUpperCase() || t === t.toLowerCase()) return t;
  return t.toLowerCase().replace(/(^|[-'’])(\p{L})/gu, (_m, p: string, c: string) => p + c.toUpperCase());
}

export function stripHonorifics(full: string): { rest: string; honorific?: string } {
  let rest = full.trim().replace(/\s+/g, " ");
  const found: string[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const h of HONORIFICS) {
      if (rest.startsWith(h + " ") || (h.endsWith(".") && rest.startsWith(h) && /\p{Lu}/u.test(rest[h.length] ?? ""))) {
        found.push(h);
        rest = rest.slice(h.length).trim();
        changed = true;
        break;
      }
    }
  }
  const suf = SUFFIXES.exec(rest);
  if (suf) rest = rest.slice(0, suf.index).trim();
  return { rest, honorific: found.length ? found.join(" ") : undefined };
}

export function splitName(full: string | null | undefined): NameParts {
  if (!full || !full.trim()) return {};
  const { rest, honorific } = stripHonorifics(full);
  const out: NameParts = honorific ? { honorific } : {};
  if (!rest) return out;

  // CJK: family name first. Japanese is usually printed with a space; Chinese often without.
  if (isCjk(rest) && !/[A-Za-z]/.test(rest)) {
    const parts = rest.split(/[\s　・]+/).filter(Boolean);
    if (parts.length >= 2) return { ...out, familyName: parts[0], givenName: parts.slice(1).join("") };
    const s = parts[0]!;
    if (s.length <= 1) return { ...out, familyName: s };
    const famLen = CN_COMPOUND.has(s.slice(0, 2)) && s.length >= 3 ? 2 : 1;
    return { ...out, familyName: s.slice(0, famLen), givenName: s.slice(famLen) };
  }

  // "Müller, Hans" (family first, comma)
  const comma = /^([^,]+),\s*(.+)$/.exec(rest);
  if (comma && !/\s/.test(comma[1]!.trim())) {
    return { ...out, familyName: titleCaseToken(comma[1]!.trim()), givenName: comma[2]!.trim() };
  }

  const tokens = rest.split(" ");
  if (tokens.length === 1) return { ...out, familyName: titleCaseToken(tokens[0]!) };

  // All-caps family name among mixed-case tokens (FR/IT convention "Jean DUPONT", "DUPONT Jean")
  const isCaps = (t: string) =>
    (t.match(/\p{L}/gu)?.length ?? 0) >= 2 && t === t.toUpperCase() && t !== t.toLowerCase();
  const capsIdx = tokens.map((t, i) => (isCaps(t) ? i : -1)).filter((i) => i >= 0);
  if (capsIdx.length > 0 && capsIdx.length < tokens.length) {
    const fam = tokens.filter(
      (_, i) => capsIdx.includes(i) || (PARTICLES.has(tokens[i]!.toLowerCase()) && capsIdx.includes(i + 1)),
    );
    const given = tokens.filter((t) => !fam.includes(t));
    return {
      ...out,
      givenName: given.join(" "),
      familyName: fam.map((t) => (PARTICLES.has(t.toLowerCase()) ? t.toLowerCase() : titleCaseToken(t))).join(" "),
    };
  }

  // Western order: family name = last token plus any preceding particles ("Ludwig van der Berg").
  let i = tokens.length - 1;
  while (i - 1 >= 1 && PARTICLES.has(tokens[i - 1]!.toLowerCase())) i--;
  return { ...out, givenName: tokens.slice(0, i).join(" "), familyName: tokens.slice(i).join(" ") };
}
