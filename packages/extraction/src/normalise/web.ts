// Website normalisation and the email-domain ~ website cross-field rule (SPEC-08 step 4).

/** "www.Firma.example/" -> "https://www.firma.example"; null when it is not a plausible host. */
export function normaliseWebsite(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let s = raw
    .normalize("NFKC")
    .trim()
    .replace(/^(?:web|www:|url|internet|website|site)\s*[:：]\s*/i, "")
    .replace(/\s+/g, "");
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (!/^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u.test(u.hostname) && !/^xn--/.test(u.hostname)) return null;
  if (!/\.[a-z]{2,63}$/i.test(u.hostname) && !/\.xn--[a-z0-9-]+$/i.test(u.hostname)) return null;
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/$/, "");
  return `https://${u.hostname.toLowerCase()}${path}`;
}

const TWO_LEVEL = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "co.jp",
  "or.jp",
  "ne.jp",
  "com.pl",
  "co.at",
  "or.at",
  "com.au",
  "co.kr",
]);

/** Registrable domain (eTLD+1, small built-in suffix list). */
export function registrableDomain(host: string): string {
  const h = host
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^.*@/, "")
    .split(/[/:?#]/)[0]!;
  const labels = h.split(".").filter(Boolean);
  const two = labels.slice(-2).join(".");
  return TWO_LEVEL.has(two) ? labels.slice(-3).join(".") : two;
}

export function emailMatchesWebsite(email: string, website: string): boolean {
  return registrableDomain(email) === registrableDomain(website);
}

/** Free-mail domains: the cross-field rule does not apply, and no website is derived from them. */
export const FREEMAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "gmx.de",
  "gmx.net",
  "web.de",
  "t-online.de",
  "outlook.com",
  "hotmail.com",
  "yahoo.com",
  "icloud.com",
  "orange.fr",
  "libero.it",
  "wp.pl",
  "onet.pl",
  "qq.com",
  "163.com",
  "126.com",
  "yahoo.co.jp",
  "freenet.de",
  "posteo.de",
]);
