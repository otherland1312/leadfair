// @relation(REQ-F-022, REQ-F-023, scope=file)
// Generic badge/QR decoder (SPEC-13, SPEC-02). Pure and offline: it runs on the device
// right after the camera reads a code. It never needs a network:
//   vCard / MeCard          -> contact fields (deterministic parser in qr.ts)
//   admin-defined patterns  -> a provider badge id (resolved later by the BadgeProvider)
//   URL                     -> kept as raw (digital-card resolver is later)
//   anything else           -> a raw badge id, resolved later when the event has a provider
import type { ContactFields } from "@leadfair/domain";
import { parseQr } from "./qr.ts";

// @relation(REQ-F-022, scope=range_start)
/** An admin-configured pattern ("no code"): a regex and the capture group holding the id. */
export interface BadgePattern {
  /** JavaScript regular expression source, matched against the whole trimmed payload */
  regex: string;
  /** capture group with the id (default 1, or the whole match when the regex has no group) */
  group?: number;
  /** provider kind that resolves ids of this pattern, e.g. "pretix" */
  provider?: string;
}
// @relation(REQ-F-022, scope=range_end)

export type Decoded =
  | { kind: "vcard" | "mecard"; fields: ContactFields; raw: string }
  | { kind: "badge_id"; id: string; provider?: string; raw: string }
  | { kind: "url"; url: string; raw: string }
  | { kind: "empty"; raw: string };

const MAX_PAYLOAD = 10_000;
/** Admin patterns only ever see this much of a payload (bounds regex work). */
export const MAX_PATTERN_INPUT = 512;

/**
 * Admin regexes run on the server: refuse constructs that can backtrack exponentially.
 * Allowed: literals, classes, anchors-free alternation at top level, quantifiers on atoms and on
 * groups that themselves contain no quantifier and no alternation. Refused: nested quantifiers
 * like (a+)+, quantified alternation like (a|ab)*, backreferences, lookarounds.
 */
export function unsafePatternReason(src: string): string | null {
  if (src.length > 200) return "pattern longer than 200 characters";
  if (/\\[1-9]|\\k</.test(src)) return "backreferences are not allowed";
  if (/\(\?<?[=!]/.test(src)) return "lookarounds are not allowed";
  const stack: { quant: boolean; alt: boolean }[] = [];
  let inClass = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === "\\") {
      i++;
      continue;
    }
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "(") stack.push({ quant: false, alt: false });
    else if (c === "|" && stack.length) stack[stack.length - 1]!.alt = true;
    else if (c === ")") {
      const g = stack.pop();
      if (!g) return "unbalanced parenthesis";
      const next = src[i + 1];
      const quantified = next === "*" || next === "+" || next === "{" || next === "?";
      if (quantified && next !== "?" && (g.quant || g.alt))
        return "nested or alternating quantifiers can take exponential time";
      if (stack.length && (g.quant || quantified)) stack[stack.length - 1]!.quant = true;
    } else if ((c === "*" || c === "+" || c === "{") && stack.length) stack[stack.length - 1]!.quant = true;
  }
  if (stack.length) return "unbalanced parenthesis";
  const unbounded = (
    src
      .replace(/\\./g, "")
      .replace(/\[[^\]]*\]/g, "")
      .match(/[*+]|\{\d+,\}/g) ?? []
  ).length;
  if (unbounded > 4) return "more than 4 unbounded quantifiers";
  return null;
}

/** Validate admin patterns once (a bad regex is a configuration error, not a scan error). */
export function compilePatterns(patterns: readonly BadgePattern[]): { re: RegExp; group: number; provider?: string }[] {
  return patterns.map((p) => {
    const unsafe = unsafePatternReason(p.regex);
    if (unsafe) throw new Error(`unsafe badge pattern: ${unsafe}`);
    const re = new RegExp(`^(?:${p.regex})$`);
    // number of capturing groups: an alternation with the empty string always matches
    const groups = new RegExp(`${p.regex}|`).exec("")!.length - 1;
    return { re, group: p.group ?? (groups > 0 ? 1 : 0), ...(p.provider ? { provider: p.provider } : {}) };
  });
}

export function decodeBadge(payload: string, patterns: readonly BadgePattern[] = []): Decoded {
  const raw = payload.slice(0, MAX_PAYLOAD);
  const t = raw.trim();
  if (!t) return { kind: "empty", raw };
  const q = parseQr(t);
  if (q.kind === "vcard" || q.kind === "mecard") return { kind: q.kind, fields: q.fields, raw };
  const bounded = t.slice(0, MAX_PATTERN_INPUT);
  for (const p of compilePatterns(patterns)) {
    const m = p.re.exec(bounded);
    if (m) {
      const id = (m[p.group] ?? m[0]).trim();
      if (id) return { kind: "badge_id", id, raw, ...(p.provider ? { provider: p.provider } : {}) };
    }
  }
  if (/^https?:\/\/\S+$/i.test(t)) return { kind: "url", url: t, raw };
  // Printable single-token payloads are treated as badge ids (pretix secrets and pseudonymization
  // ids, most organiser barcodes). Multi-line free text is not an id.
  if (/^[\x21-\x7e]{4,200}$/.test(t)) return { kind: "badge_id", id: t, raw };
  return { kind: "empty", raw };
}

/** Name shown in the capture toast: "Anna Becker", or null when the name follows later. */
export function displayName(f: ContactFields): string | null {
  const n = [f.firstName, f.lastName]
    .filter((x) => x && x.trim())
    .join(" ")
    .trim();
  return n || null;
}
