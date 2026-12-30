// @relation(US-110, US-121, US-122, scope=file)
// Opaque bearer tokens: `<prefix>_<id, 32 hex>_<secret, 43 base64url>`, like the
// API keys of SPEC-20. Only sha256(secret) is stored; the id finds the row, the hash proves possession.
//   lfs_  sign-in session (phone or console)
//   lfi_  personal invite link of a member (multi-use by that person until it expires)
//   lfj_  join QR of an event for one day
//   lfl_  one-time e-mail sign-in link
import { randomBytes, randomUUID } from "node:crypto";
import { hashSecret } from "./apikeys.ts";

export type TokenPrefix = "lfs" | "lfi" | "lfj" | "lfl";

export function newToken(prefix: TokenPrefix): { id: string; token: string; secretHash: string } {
  const id = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  return { id, token: `${prefix}_${id.replaceAll("-", "")}_${secret}`, secretHash: hashSecret(secret) };
}

const RE: Record<TokenPrefix, RegExp> = {
  lfs: /^lfs_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/,
  lfi: /^lfi_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/,
  lfj: /^lfj_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/,
  lfl: /^lfl_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/,
};

export function parseToken(prefix: TokenPrefix, token: string): { id: string; secretHash: string } | null {
  const m = RE[prefix].exec(token);
  if (!m) return null;
  const h = m[1]!;
  return {
    id: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
    secretHash: hashSecret(m[2]!),
  };
}

export const isSessionToken = (t: string) => t.startsWith("lfs_");
