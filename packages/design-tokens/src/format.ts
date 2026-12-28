// Message formatting shared by both apps' catalogues: `{name}` placeholders and the ICU plural subset
// `{n, plural, =0 {…} one {…} other {…}}` with `#` for the number (microcopy rule: correct
// plurals via ICU in both catalogues). No dependency; nested placeholders inside plural branches work.

export type Params = Record<string, string | number>;

/**
 * Plural category without Intl.PluralRules: Hermes (the React Native engine) ships only Intl.Collator,
 * DateTimeFormat and NumberFormat. EN and DE share the CLDR rule "one" for exactly 1 (integer,
 * no visible decimals), "other" otherwise. Other languages use Intl.PluralRules when the engine has it.
 */
export function pluralCategory(lang: string, n: number): string {
  const base = lang.toLowerCase().split(/[-_]/)[0];
  if (base === "en" || base === "de") return n === 1 ? "one" : "other";
  // ds-lint-allow hermes-intl: guarded by the typeof check below; never reached for en/de
  const PR = (globalThis.Intl as { PluralRules?: typeof Intl.PluralRules } | undefined)?.PluralRules;
  // ds-lint-allow hermes-intl: only when the engine has it
  if (typeof PR === "function") return new PR(lang).select(n);
  return n === 1 ? "one" : "other";
}

/** Locale digits via Intl.NumberFormat (available on Hermes), plain String() as a fallback. */
function digits(lang: string, n: number): string {
  try {
    return new Intl.NumberFormat(lang).format(n);
  } catch {
    return String(n);
  }
}

/** Find the matching close brace for the open brace at `i`. */
function close(s: string, i: number): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    if (s[j] === "{") depth++;
    else if (s[j] === "}" && --depth === 0) return j;
  }
  return -1;
}

function plural(lang: string, n: number, body: string, params: Params): string {
  const branches = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    const m = /^\s*(=\d+|zero|one|two|few|many|other)\s*\{/.exec(body.slice(i));
    if (!m) break;
    const open = i + m[0].length - 1;
    const end = close(body, open);
    if (end < 0) break;
    branches.set(m[1]!, body.slice(open + 1, end));
    i = end + 1;
  }
  const pick = branches.get(`=${n}`) ?? branches.get(pluralCategory(lang, n)) ?? branches.get("other") ?? "";
  return format(lang, pick.replace(/#/g, digits(lang, n)), params);
}

/** Format a catalogue message. Unknown placeholders stay visible as `{name}` so tests catch them. */
export function format(lang: string, msg: string, params: Params = {}): string {
  let out = "";
  let i = 0;
  while (i < msg.length) {
    const c = msg[i]!;
    if (c !== "{") {
      out += c;
      i++;
      continue;
    }
    const end = close(msg, i);
    if (end < 0) {
      out += msg.slice(i);
      break;
    }
    const inner = msg.slice(i + 1, end);
    const pm = /^\s*(\w+)\s*,\s*plural\s*,([\s\S]*)$/.exec(inner);
    if (pm) {
      const v = params[pm[1]!];
      out += v === undefined ? `{${pm[1]}}` : plural(lang, Number(v), pm[2]!, params);
    } else {
      const k = inner.trim();
      out += params[k] !== undefined ? String(params[k]) : `{${k}}`;
    }
    i = end + 1;
  }
  return out;
}

/** Placeholder names a message uses (plural variables and placeholders inside branches included). */
export function placeholders(msg: string): string[] {
  const names = new Set<string>();
  const walk = (m: string) => {
    let i = 0;
    while (i < m.length) {
      if (m[i] !== "{") {
        i++;
        continue;
      }
      const end = close(m, i);
      if (end < 0) return;
      const inner = m.slice(i + 1, end);
      const pm = /^\s*(\w+)\s*,\s*plural\s*,([\s\S]*)$/.exec(inner);
      if (pm) {
        names.add(pm[1]!);
        // branch bodies: walk the text inside each `key {…}`
        let j = 0;
        const body = pm[2]!;
        while (j < body.length) {
          const b = /^\s*(=\d+|zero|one|two|few|many|other)\s*\{/.exec(body.slice(j));
          if (!b) break;
          const open = j + b[0].length - 1;
          const e = close(body, open);
          if (e < 0) break;
          walk(body.slice(open + 1, e));
          j = e + 1;
        }
      } else if (/^\s*\w+\s*$/.test(inner)) names.add(inner.trim());
      i = end + 1;
    }
  };
  walk(msg);
  return [...names].sort();
}
