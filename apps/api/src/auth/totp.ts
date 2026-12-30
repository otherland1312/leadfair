// @relation(US-412, REQ-NF-045, scope=file)
// TOTP second factor (RFC 6238, SHA-1, 6 digits, 30 s) for e-mail-link identities.
// Company logins through Zitadel bring their own MFA (amr). The secret is sealed with AES-256-GCM under a key
// derived from the server hash secret; the AAD binds it to the identity, so a sealed value cannot be moved.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

export const STEP_SEC = 30;
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32(buf: Uint8Array): string {
  let bits = 0;
  let v = 0;
  let out = "";
  for (const b of buf) {
    v = (v << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(v << (5 - bits)) & 31];
  return out;
}

export function fromBase32(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let v = 0;
  const out: number[] = [];
  for (const ch of clean) {
    v = (v << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((v >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function hotp(secret: Buffer, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", secret).update(msg).digest();
  const o = h[h.length - 1]! & 0xf;
  const code = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(code % 1_000_000).padStart(6, "0");
}

export const stepAt = (ms: number) => Math.floor(ms / 1000 / STEP_SEC);
export const totp = (secret: Buffer, ms: number) => hotp(secret, stepAt(ms));

/** The matching step within ±1 step (clock drift), or null. Constant work per call. */
export function verifyTotp(secret: Buffer, code: string, ms: number): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const now = stepAt(ms);
  let hit: number | null = null;
  for (const s of [now - 1, now, now + 1]) if (hotp(secret, s) === code && hit === null) hit = s;
  return hit;
}

export const newTotpSecret = () => randomBytes(20);

export function otpauthUri(secret: Buffer, account: string, issuer = "leadfair"): string {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${base32(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=${STEP_SEC}`;
}

/** Seal a TOTP seed with the `totp` subkey of the server key hierarchy (keys.ts); aad = issuer|subject. */
export function seal(key: Buffer, aad: string, secret: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(secret), c.final()]);
  return `v1.${iv.toString("base64url")}.${ct.toString("base64url")}.${c.getAuthTag().toString("base64url")}`;
}

export function unseal(key: Buffer, aad: string, sealed: string): Buffer {
  const [v, iv, ct, tag] = sealed.split(".");
  if (v !== "v1" || !iv || !ct || !tag) throw new Error("unknown sealed format");
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]);
}
