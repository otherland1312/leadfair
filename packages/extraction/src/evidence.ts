// SPEC-08 step 3: each value carries an evidence substring that must occur in the OCR text, or it
// is flagged `inferred`. OCR is noisy, so the match is approximate: compact both strings (case,
// whitespace and punctuation removed) and accept a substring within ~20% edit distance.

export const compact = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");

/** Smallest edit distance between `needle` and any substring of `hay` (Sellers, O(n*m)). */
export function substringDistance(hay: string, needle: string): number {
  let prev = new Array<number>(hay.length + 1).fill(0);
  for (let i = 1; i <= needle.length; i++) {
    const cur = new Array<number>(hay.length + 1);
    cur[0] = i;
    for (let j = 1; j <= hay.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (needle[i - 1] === hay[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return Math.min(...prev);
}

/** true when `needle` occurs in `haystack` up to ~20% edits (none for needles under 5 chars). */
export function fuzzyContains(haystack: string, needle: string): boolean {
  // Bounded work on the event loop: OCR as sent to the model, needles up to 200 chars.
  const h = compact(haystack.slice(0, 6000));
  const n = compact(needle.slice(0, 200));
  if (!n) return false;
  if (h.includes(n)) return true;
  const max = n.length >= 5 ? Math.max(1, Math.floor(n.length * 0.2)) : 0;
  return max > 0 && substringDistance(h, n) <= max;
}
