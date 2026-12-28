// Tenant-scoped API keys (SPEC-20): `lfk_<key id, 32 hex>_<secret, 43 base64url>`.
// Stored: sha256(secret) only. Checked through the SECURITY DEFINER auth_api_key(), which matches
// id + hash and expiry/revocation in SQL and returns the tenant and grants, never the hash.
import { randomBytes, randomUUID, createHash } from "node:crypto";

const RE = /^lfk_([0-9a-f]{32})_([A-Za-z0-9_-]{43})$/;

export function newApiKey(): { id: string; key: string; secretHash: string } {
  const id = randomUUID();
  const secret = randomBytes(32).toString("base64url");
  return { id, key: `lfk_${id.replaceAll("-", "")}_${secret}`, secretHash: hashSecret(secret) };
}

export const hashSecret = (secret: string) => createHash("sha256").update(secret).digest("hex");

export function parseApiKey(key: string): { id: string; secretHash: string } | null {
  const m = RE.exec(key);
  if (!m) return null;
  const h = m[1]!;
  return {
    id: `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`,
    secretHash: hashSecret(m[2]!),
  };
}

export const isApiKeyShaped = (t: string) => t.startsWith("lfk_");
