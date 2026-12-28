// The event's material list. A follow-up mail without confirmed double opt-in (reply mode) may name
// a requested material when the event manager listed it ("Preisliste", "Datenblatt DR-40"): by its name only. The
// strict commercial filter (grounding.ts commercialHits) still strikes everything else in the same line:
// amounts, %, plain numbers, offer / discount / free / sample / invitation words. How:
//   - a list entry is valid only when its one commercial word is a price word ("Preis-", "price", "pricing") and
//     nothing else in it is commercial (no amount, %, number, offer word, newsletter /
//     invitation / voucher word, link or instruction): so
//     "Preisliste" is a material, "Preisliste mit 10 % Rabatt", "Sonderpreisliste" or "Gratismuster" never are;
//   - in a requested item or task title, an occurrence of a listed name (whole words in order, case and accents
//     folded, the last word may carry a plural ending) is blanked, and the filter runs on what is left. So
//     "Preisliste für den DR-40" passes, "Preisliste mit 10 % Rabatt" and "Preislistenrabatt" are still struck.
// The check runs again when a draft is built (an entry stored under an older rule cannot widen the filter).
import { CHECKER, commercialHits, OFFERS_NEED_DOI, findLinks, norm, PROMO, UPSELL } from "./grounding.ts";
import { detectInjection } from "@leadfair/extraction";

export const MATERIALS_MAX = 30;
export const MATERIAL_NAME_MAX = 80;
const MATERIAL_WORDS_MAX = 6;

export type MaterialProblem = "empty" | "too_long" | "characters" | "commercial" | "link" | "instruction" | "duplicate";

/** the price stems an entry may hold (the only commercial words a material name may carry) */
const PRICE = /preis|pricing|prices?/gu;

/** the commercial hits of one entry that are not just a price word ("preisliste" ok; "preisvorteil", "10 %" not) */
function nonPriceHits(name: string): string[] {
  return commercialHits(name).filter((h) => {
    const rest = norm(h).replace(PRICE, "").trim();
    return rest !== "" && (/\d|[%€$£]/u.test(h) || commercialHits(rest).length > 0 || rest === norm(h));
  });
}

/** why a material name cannot be listed (null = it can) */
export function materialProblem(raw: string): MaterialProblem | null {
  const name = raw.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (!name) return "empty";
  if (name.length > MATERIAL_NAME_MAX || name.split(" ").length > MATERIAL_WORDS_MAX) return "too_long";
  if (findLinks(name).length) return "link";
  if (detectInjection(name).suspected || CHECKER.test(norm(name))) return "instruction";
  const folded = ` ${norm(name)} `;
  PROMO.lastIndex = 0;
  if (PROMO.test(folded) || UPSELL.test(folded) || OFFERS_NEED_DOI.test(folded) || nonPriceHits(name).length)
    return "commercial";
  // letters, digits (product codes only: a plain number is caught above), space and - . / & ' ( )
  if (!/^[\p{L}\p{N}][\p{L}\p{N} .\-/&'’()]*$/u.test(name)) return "characters";
  return null;
}

/** the problems of a whole list (index -> problem); duplicates count after folding */
export function materialListProblems(
  names: readonly string[],
): { index: number; name: string; problem: MaterialProblem }[] {
  const seen = new Set<string>();
  const out: { index: number; name: string; problem: MaterialProblem }[] = [];
  names.forEach((name, index) => {
    const problem = materialProblem(name);
    const key = norm(name);
    if (problem) out.push({ index, name, problem });
    else if (seen.has(key)) out.push({ index, name, problem: "duplicate" });
    seen.add(key);
  });
  return out;
}

/** the stored form of a list: trimmed, single spaces */
export const cleanMaterialName = (raw: string) => raw.normalize("NFKC").replace(/\s+/g, " ").trim();

/** the entries that pass the rule today (used when a draft is built) */
export function usableMaterials(names: readonly string[] | null | undefined): string[] {
  return [
    ...new Set(
      (names ?? [])
        .slice(0, MATERIALS_MAX)
        .map(cleanMaterialName)
        .filter((n) => !materialProblem(n)),
    ),
  ];
}

const TOKEN = /[\p{L}\p{N}]+/gu;
const PLURAL = ["", "n", "s", "e", "en", "es"];

/**
 * The text with every listed material name blanked (whole words in order; only spaces or "-" between them; the last
 * word may carry a plural ending). What is left goes through the strict filter as before.
 */
export function blankMaterials(text: string, materials: readonly string[]): string {
  if (!materials.length) return text;
  const toks = [...text.matchAll(TOKEN)].map((m) => ({ f: norm(m[0]), start: m.index!, end: m.index! + m[0].length }));
  const spans: [number, number][] = [];
  for (const mat of materials) {
    const want = (mat.match(TOKEN) ?? []).map(norm).filter(Boolean);
    if (!want.length) continue;
    for (let i = 0; i + want.length <= toks.length; i++) {
      let ok = true;
      for (let j = 0; j < want.length && ok; j++) {
        const t = toks[i + j]!;
        const last = j === want.length - 1;
        ok = last ? PLURAL.some((s) => t.f === want[j] + s) : t.f === want[j];
        if (ok && j > 0 && !/^[\s-]+$/u.test(text.slice(toks[i + j - 1]!.end, t.start))) ok = false;
      }
      if (ok) spans.push([toks[i]!.start, toks[i + want.length - 1]!.end]);
    }
  }
  if (!spans.length) return text;
  let out = text;
  for (const [s, e] of spans.sort((a, b) => b[0] - a[0])) out = out.slice(0, s) + " ".repeat(e - s) + out.slice(e);
  return out;
}
