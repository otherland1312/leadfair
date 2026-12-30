// Signed links in visitor mails (short). No personal data in a link: tenant id + row id (+ DOI
// cycle + expiry) packed as bytes + a 128-bit HMAC with the tenant's hash key (repo.tenantHashKey),
// base64url. Unknown, altered or foreign tokens look the same to a caller.
import { createHmac, timingSafeEqual } from "node:crypto";
import { pageLogo } from "../branding/assets.ts";
import type { Ctx } from "../http/index.ts";

const uuidBytes = (u: string) => Buffer.from(u.replace(/-/g, ""), "hex");
const bytesUuid = (b: Buffer) => {
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const mac = (hashKey: string, purpose: string, data: Buffer) =>
  createHmac("sha256", hashKey).update(purpose).update(data).digest().subarray(0, 16);
const b64 = (b: Buffer) => b.toString("base64url");
const unb64 = (s: string): Buffer | null => (/^[A-Za-z0-9_-]+$/.test(s) ? Buffer.from(s, "base64url") : null);

/** unsubscribe token: tenant + message id + HMAC (no expiry: an unsubscribe link always works); 64 chars */
export const unsubscribeToken = (hashKey: string, tenantId: string, messageId: string) => {
  const data = Buffer.concat([uuidBytes(tenantId), uuidBytes(messageId)]);
  return b64(Buffer.concat([data, mac(hashKey, "unsubscribe", data)]));
};
export function parseUnsubscribe(
  tok: string,
  hashKey: (tenantId: string) => string,
): { tenantId: string; messageId: string } | null {
  const b = tok.length === 64 ? unb64(tok) : null;
  if (!b || b.length !== 48) return null;
  const tenantId = bytesUuid(b.subarray(0, 16));
  const want = mac(hashKey(tenantId), "unsubscribe", b.subarray(0, 32));
  return timingSafeEqual(want, b.subarray(32)) ? { tenantId, messageId: bytesUuid(b.subarray(16, 32)) } : null;
}

// @relation(US-235, scope=range_start)
/** DOI token: tenant + consent record + DOI cycle + expiry (unix s) + HMAC; 72 chars */
export const doiToken = (hashKey: string, tenantId: string, consentId: string, expires: Date, cycle: number) => {
  const tail = Buffer.alloc(6);
  tail.writeUInt16BE(cycle & 0xffff, 0);
  tail.writeUInt32BE(Math.floor(expires.getTime() / 1000) >>> 0, 2);
  const data = Buffer.concat([uuidBytes(tenantId), uuidBytes(consentId), tail]);
  return b64(Buffer.concat([data, mac(hashKey, "doi", data)]));
};
// @relation(US-235, scope=range_end)
export function parseDoi(
  tok: string,
  hashKey: (tenantId: string) => string,
  now = new Date(),
): { tenantId: string; consentId: string; cycle: number; expires: Date; expired: boolean } | null {
  const b = tok.length === 72 ? unb64(tok) : null;
  if (!b || b.length !== 54) return null;
  const tenantId = bytesUuid(b.subarray(0, 16));
  if (!timingSafeEqual(mac(hashKey(tenantId), "doi", b.subarray(0, 38)), b.subarray(38))) return null;
  const expires = new Date(b.readUInt32BE(34) * 1000);
  return {
    tenantId,
    consentId: bytesUuid(b.subarray(16, 32)),
    cycle: b.readUInt16BE(32),
    expires,
    expired: expires.getTime() < now.getTime(),
  };
}

/** Client address of a public request: the socket peer; X-Forwarded-For only behind a trusted proxy (TRUST_PROXY=1, TRUST_PROXY_HOPS). */
export function clientIp(c: Ctx): string | null {
  if (process.env.TRUST_PROXY === "1") {
    // proxies append; the client could write the left-most entry itself. Take the entry
    // TRUST_PROXY_HOPS (default 1) from the right: the address our own proxy saw.
    const parts = (c.req.header("x-forwarded-for") ?? "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    const hops = Math.max(1, Number(process.env.TRUST_PROXY_HOPS ?? 1) || 1);
    const xff = parts[parts.length - hops];
    if (xff && /^[0-9a-fA-F:.]{2,45}$/.test(xff)) return xff;
  }
  const a = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket
    ?.remoteAddress;
  return a && /^[0-9a-fA-F:.]{2,45}$/.test(a) ? a : null;
}

export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

/** Public page (no login): no third-party resources, no referrer, not cacheable, not frameable. */
export const PUBLIC_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
  "content-security-policy":
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
const STYLE =
  "body{font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:18px;line-height:1.5;max-width:34rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a;background:#fff}h1{font-size:1.6rem}button{font:inherit;font-size:1.1rem;min-height:48px;padding:.7rem 1.4rem;border-radius:.5rem;cursor:pointer}button.primary{border:0;background:#0b57d0;color:#fff}button.secondary{border:1px solid #555;background:#fff;color:#1a1a1a}blockquote{margin:1rem 0;padding:.6rem 1rem;border-left:4px solid #0b57d0;background:#f3f6fc}.sub{font-size:.9rem;color:#444}footer{margin-top:2.5rem;padding-top:1rem;border-top:1px solid #ddd;font-size:.9rem;color:#444}a{color:#0b57d0}.lc-by{margin-top:1.5rem}.lc-head{margin-bottom:1.5rem}.lc-cust{display:block;max-width:100%;height:auto}";

/** who is behind the page (controller contact + privacy notice) */
export interface PageFooter {
  company?: string | null;
  contactEmail?: string | null;
  privacyUrl?: string | null;
  // @relation(US-124, scope=range_start)
  /** The company's logo (<img>, same origin, alt = company name), shown as the page header */
  logoHtml?: string | null;
  // @relation(US-124, scope=range_end)
}
export function publicPage(lang: "de" | "en", title: string, inner: string, foot: PageFooter = {}): string {
  const parts = [
    foot.company ? esc(foot.company) : null,
    foot.contactEmail ? `<a href="mailto:${esc(foot.contactEmail)}">${esc(foot.contactEmail)}</a>` : null,
    foot.privacyUrl
      ? `<a href="${esc(foot.privacyUrl)}" rel="noopener">${lang === "de" ? "Datenschutzhinweise" : "Privacy notice"}</a>`
      : null,
  ].filter(Boolean);
  const footer = parts.length ? `<footer>${parts.join(" · ")}</footer>` : "";
  // the page belongs to the company (controller); the leadfair logo (processor) stays small at the end (brand.md)
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><style>${STYLE}</style></head><body>${foot.logoHtml ? `<header class="lc-head">${foot.logoHtml}</header>` : ""}<main><h1>${esc(title)}</h1>${inner}</main>${footer}<div class="lc-by">${pageLogo(24)}</div></body></html>`;
}

/** the page language when the token gives none: Accept-Language (de first match), else en */
export function acceptLang(header: string | undefined): "de" | "en" {
  const first = (header ?? "")
    .split(",")
    .map((x) => x.trim().slice(0, 2).toLowerCase())
    .find((x) => x === "de" || x === "en");
  return first === "de" ? "de" : "en";
}

/** e••••@visitor.example */
export const maskEmail = (e: string) => {
  const at = e.indexOf("@");
  return at > 0 ? `${e[0]}••••${e.slice(at)}` : "••••";
};
