// @relation(US-332-AC1, scope=range_start)
// The closest valid picklist value for a value the CRM rejected. Case, accents and
// punctuation are ignored first ("trade show" -> "Trade Show"); otherwise the smallest edit distance
// relative to the length, and only when it is close enough to be a plausible fix.
const norm = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
// @relation(US-332-AC1, scope=range_end)

export function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++)
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n]!;
}

export function closestValue(sent: string, allowed: readonly string[]): string | null {
  const s = norm(sent);
  if (!s || !allowed.length) return null;
  const exact = allowed.find((v) => norm(v) === s);
  if (exact) return exact;
  // a value that contains the other ("Trade Show 2026" -> "Trade Show")
  const contains = allowed
    .filter((v) => norm(v) && (s.includes(norm(v)) || norm(v).includes(s)))
    .sort((a, b) => Math.abs(norm(a).length - s.length) - Math.abs(norm(b).length - s.length));
  if (contains[0]) return contains[0];
  let best: { v: string; d: number } | null = null;
  for (const v of allowed) {
    const d = editDistance(s, norm(v)) / Math.max(s.length, norm(v).length, 1);
    if (!best || d < best.d) best = { v, d };
  }
  return best && best.d <= 0.5 ? best.v : null;
}
