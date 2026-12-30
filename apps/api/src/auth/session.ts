// @relation(US-242-AC3, scope=file)
// Core-issued sign-in sessions. A session is an opaque `lfs_` token (sha256 stored) for one
// identity (issuer + subject, the same key memberships use), optionally bound to one device.
// Lifetime: a phone session never ends inside the event window: it runs at least
// until the latest event end in the member's scope + 2 days (and at least 14 days), capped at 180 days.
// Console sessions run 12 hours. Revocation is server side (sign-out, admin wipe handled by the device row).
import type { Db } from "@leadfair/db";
import { newToken, parseToken } from "./tokens.ts";
import type { Identity } from "./providers.ts";

export const DAY = 86_400_000;
export const CONSOLE_TTL_MS = 12 * 3600_000;
export const DEVICE_MIN_MS = 14 * DAY;
export const DEVICE_MAX_MS = 180 * DAY;
/** never sign a booth phone out during the event: event end + this */
export const EVENT_GRACE_MS = 2 * DAY;

/** End of an event day (ends_on, a date) as an instant: the next midnight UTC + 1 h covers Europe. */
export function eventEnd(endsOn: string | Date | null | undefined): number | null {
  if (!endsOn) return null;
  const d =
    typeof endsOn === "string"
      ? new Date(`${endsOn.slice(0, 10)}T00:00:00Z`)
      : new Date(Date.UTC(endsOn.getFullYear(), endsOn.getMonth(), endsOn.getDate()));
  if (Number.isNaN(d.getTime())) return null;
  return d.getTime() + DAY + 3600_000;
}

// @relation(US-123, scope=range_start)
/**
 * Expiry of a device session issued at `now`: max(now + 14 d, latest event end + 2 d, access_until), at most
 * now + 180 d. `accessUntil` (temporary staff) never shortens the session below the event window: the
 * membership itself ends access, the session only carries the identity.
 */
export function deviceSessionExpiry(
  now: number,
  eventEnds: (number | null)[],
  accessUntil: number | null = null,
): number {
  const ends = eventEnds.filter((x): x is number => x !== null).map((e) => e + EVENT_GRACE_MS);
  const want = Math.max(now + DEVICE_MIN_MS, ...ends, accessUntil ?? 0);
  return Math.min(want, now + DEVICE_MAX_MS);
}
// @relation(US-123, scope=range_end)

export interface SessionRow {
  id: string;
  issuer: string;
  subject: string;
  email: string | null;
  kind: "device" | "console";
  deviceId: string | null;
  mfa: boolean;
  expiresAt: Date;
  revokedAt: Date | null;
  revokeReason: string | null;
  displayName: string | null;
  tenantId: string | null;
  uploadOnly: boolean;
}

export interface OpenSession {
  identity: Identity;
  kind: "device" | "console";
  deviceId?: string | null;
  via: "link" | "invite" | "join" | "refresh";
  expiresAt: number;
  /** the workspace this session works in (phone sessions always have one) */
  tenantId?: string | null;
}

export async function openSession(db: Db, o: OpenSession): Promise<{ token: string; id: string; expiresAt: string }> {
  const t = newToken("lfs");
  await db.unscoped(
    "select * from auth_session_open($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    [
      t.id,
      t.secretHash,
      o.identity.issuer,
      o.identity.subject,
      o.identity.email ?? null,
      o.kind,
      o.deviceId ?? null,
      o.identity.mfa,
      o.via,
      new Date(o.expiresAt),
    ],
    `session:${t.id}`,
  );
  if (o.tenantId)
    await db.unscoped(
      "select * from auth_session_bind($1, $2, $3)",
      [t.id, t.secretHash, o.tenantId],
      `session:${t.id}`,
    );
  return { token: t.token, id: t.id, expiresAt: new Date(o.expiresAt).toISOString() };
}

/** The session row of a token, or null when the token is malformed or unknown (revoked/expired rows are returned). */
export async function readSession(db: Db, token: string): Promise<SessionRow | null> {
  const k = parseToken("lfs", token);
  if (!k) return null;
  const r = (await db.unscoped("select * from auth_session_check($1, $2)", [k.id, k.secretHash], `session:${k.id}`))
    .rows[0];
  if (!r) return null;
  return {
    id: k.id,
    issuer: r.issuer,
    subject: r.subject,
    email: r.email,
    kind: r.kind,
    deviceId: r.device_id,
    mfa: r.mfa,
    expiresAt: new Date(r.expires_at),
    revokedAt: r.revoked_at ? new Date(r.revoked_at) : null,
    revokeReason: r.revoke_reason,
    displayName: r.display_name,
    tenantId: r.tenant_id ?? null,
    uploadOnly: r.upload_only === true,
  };
}

export const sessionLive = (s: SessionRow, now = Date.now()) => !s.revokedAt && s.expiresAt.getTime() > now;

/** "sign out anyway": upload-only, at most 7 more days */
export async function keepForUpload(db: Db, token: string): Promise<boolean> {
  const k = parseToken("lfs", token);
  if (!k) return false;
  return (
    (
      await db.unscoped(
        "select * from auth_session_keep_upload($1, $2) as r(ok)",
        [k.id, k.secretHash],
        `session:${k.id}`,
      )
    ).rows[0]?.ok === true
  );
}

/** Update the caller's own session (the token proves it): extend, mark MFA, or revoke. */
export async function updateSession(
  db: Db,
  token: string,
  o: { expiresAt?: number; mfa?: boolean; revoke?: string },
): Promise<boolean> {
  const k = parseToken("lfs", token);
  if (!k) return false;
  const r = await db.unscoped(
    "select * from auth_session_update($1, $2, $3, $4, $5) as r(ok)",
    [k.id, k.secretHash, o.expiresAt ? new Date(o.expiresAt) : null, o.mfa ?? null, o.revoke ?? null],
    `session:${k.id}`,
  );
  return r.rows[0]?.ok === true;
}

export async function touchSession(db: Db, id: string) {
  await db.unscoped("select * from auth_session_touch($1)", [id], `session:${id}`);
}
