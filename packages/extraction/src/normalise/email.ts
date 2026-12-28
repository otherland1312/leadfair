// Email normalisation and validation (SPEC-08 step 4). Syntax check always; MX check optional
// (network), cached per domain, never blocks the fast path.
import { resolveMx } from "node:dns/promises";

export interface NormalisedEmail {
  value: string;
  valid: boolean;
  reason?: string;
}

/** Undo common card/OCR spellings: "name (at) firma.example", "name[at]example.com", "E-Mail: ...", spaces. */
export function cleanEmail(raw: string): string {
  return raw
    .normalize("NFKC")
    .trim()
    .replace(/^(?:e-?mail|mail|courriel|e|email|邮箱|電子メール|メール)(?:\s*[:：]\s*|\s+(?=\S+@))/iu, "")
    .replace(/^mailto:/i, "")
    .replace(/\s*[([{]\s*(?:at|ät|@)\s*[)\]}]\s*/gi, "@")
    .replace(/\s+@\s+/g, "@")
    .replace(/\s*[([{]\s*(?:dot|punkt|point|punto|kropka)\s*[)\]}]\s*/gi, ".")
    .replace(/\s+/g, "")
    .replace(/[,;.]+$/, "")
    .toLowerCase();
}

// Local part: RFC 5322 dot-atom subset. Domain: labels of letters/digits/hyphen (IDN allowed).
const LOCAL = /^[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+(?:\.[\p{L}\p{N}!#$%&'*+/=?^_`{|}~-]+)*$/u;
const LABEL = /^(?!-)[\p{L}\p{N}-]{1,63}(?<!-)$/u;

export function normaliseEmail(raw: string | null | undefined): NormalisedEmail | null {
  if (!raw || !raw.trim()) return null;
  const value = cleanEmail(raw);
  const at = value.lastIndexOf("@");
  if (at <= 0) return { value, valid: false, reason: "no @" };
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (value.length > 254 || local.length > 64) return { value, valid: false, reason: "too long" };
  if (!LOCAL.test(local)) return { value, valid: false, reason: "local part" };
  const labels = domain.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return { value, valid: false, reason: "domain" };
  if (!/^\p{L}{2,63}$/u.test(labels.at(-1)!)) return { value, valid: false, reason: "tld" };
  // Non-ASCII local parts are rare and the typical OCR/homoglyph failure (Cyrillic "е"): flag.
  if (/[^\x00-\x7f]/.test(local)) return { value, valid: true, reason: "non_ascii_local" };
  return { value, valid: true };
}

/** Optional MX check with a per-domain cache. Unknown (timeout, DNS error) never fails a field. */
export class MxChecker {
  private cache = new Map<string, Promise<"ok" | "none" | "unknown">>();
  private timeoutMs: number;
  private resolve: (d: string) => Promise<unknown[]>;
  constructor(opts: { timeoutMs?: number; resolve?: (d: string) => Promise<unknown[]> } = {}) {
    this.timeoutMs = opts.timeoutMs ?? 500;
    this.resolve = opts.resolve ?? resolveMx;
  }
  check(email: string): Promise<"ok" | "none" | "unknown"> {
    const domain = email.slice(email.lastIndexOf("@") + 1);
    let p = this.cache.get(domain);
    if (!p) {
      p = Promise.race([
        this.resolve(domain).then(
          (r) => (r.length ? "ok" : "none") as "ok" | "none",
          (e: NodeJS.ErrnoException) =>
            (e?.code === "ENOTFOUND" || e?.code === "ENODATA" ? "none" : "unknown") as "none" | "unknown",
        ),
        new Promise<"unknown">((r) => setTimeout(() => r("unknown"), this.timeoutMs).unref()),
      ]);
      this.cache.set(domain, p);
    }
    return p;
  }
}
