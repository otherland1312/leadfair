// @relation(REQ-F-081, scope=file)
// Standard Webhooks signatures (SPEC-18): HMAC-SHA256 over `<id>.<timestamp>.<body>`
// with the base64-decoded `whsec_` secret, sent as `webhook-signature: v1,<base64>`. During a
// secret rotation every delivery carries one signature per active secret (space separated), so a
// receiver can switch secrets at any point inside the overlap window. Receivers reject timestamps
// more than 5 minutes off (replay protection) and compare in constant time.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const SECRET_PREFIX = "whsec_";
export const DEFAULT_TOLERANCE_SEC = 300;

export function newWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString("base64")}`;
}

function keyOf(secret: string): Buffer {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error("not a webhook secret");
  const key = Buffer.from(secret.slice(SECRET_PREFIX.length), "base64");
  if (key.length < 24) throw new Error("webhook secret too short");
  return key;
}

export function sign(secret: string, msgId: string, timestampSec: number, body: string): string {
  return `v1,${createHmac("sha256", keyOf(secret)).update(`${msgId}.${timestampSec}.${body}`).digest("base64")}`;
}

/** The `webhook-signature` header for all active secrets. */
export const signatureHeader = (secrets: readonly string[], msgId: string, timestampSec: number, body: string) =>
  secrets.map((s) => sign(s, msgId, timestampSec, body)).join(" ");

export interface VerifyInput {
  id: string | null | undefined;
  timestamp: string | null | undefined;
  signature: string | null | undefined;
  body: string;
}

/** Receiver-side check (also the README snippet): true when one signature matches and the timestamp is fresh. */
export function verifyWebhook(
  secret: string,
  h: VerifyInput,
  opts: { nowSec?: number; toleranceSec?: number } = {},
): boolean {
  if (!h.id || !h.timestamp || !h.signature || !/^\d{1,12}$/.test(h.timestamp)) return false;
  const ts = Number(h.timestamp);
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - ts) > (opts.toleranceSec ?? DEFAULT_TOLERANCE_SEC)) return false;
  const expected = Buffer.from(sign(secret, h.id, ts, h.body).slice(3), "base64");
  return h.signature.split(" ").some((part) => {
    const [v, sig] = part.split(",", 2);
    if (v !== "v1" || !sig) return false;
    const got = Buffer.from(sig, "base64");
    return got.length === expected.length && timingSafeEqual(got, expected);
  });
}
