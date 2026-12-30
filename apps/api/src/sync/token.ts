// @relation(REQ-NF-046, scope=file)
// PowerSync client token (ADR-003, SPEC-05 read path). The API is the only issuer: it decides the
// device's buckets from the same policy that guards the REST routes, so the sync rules can never
// grant more than RLS + policy. Claims:
//   sub   principal ref (user:<uuid> | apikey:<uuid>) = lead.captured_by_principal -> own leads
//   tid   tenant id
//   evs   event ids in the caller's event scope (all tenant events for owner/admin)
//   mevs  events whose leads the caller sees in full (managers); [] for booth staff / devices
//   tevs  events whose team view + note log the caller receives (team.read; users only)
// HS256 with a key shared with the PowerSync service. POWERSYNC_JWT_SECRET is the key in base64url
// (the JWKS `k` value PowerSync reads), at least 32 bytes; it lives in .env, never in git.
import { SignJWT } from "jose";
import { teamViewEvents } from "@leadfair/policy";
import type { Principal } from "../auth/principal.ts";

export const SYNC_TOKEN_TTL_S = 5 * 60; // short: role and scope changes take effect within minutes
export const SYNC_ISSUER = "leadfair-api";
export const SYNC_KID = "leadfair-sync";
const MANAGER_ROLES = new Set(["owner", "admin", "event_manager"]);

export interface SyncTokenConfig {
  secret: string;
  audience: string;
  endpoint: string;
}

export function syncTokenConfig(env: Record<string, string | undefined> = process.env): SyncTokenConfig | null {
  const secret = env.POWERSYNC_JWT_SECRET;
  if (!secret || !/^[A-Za-z0-9_-]+$/.test(secret) || Buffer.from(secret, "base64url").length < 32) return null;
  return {
    secret,
    audience: env.POWERSYNC_JWT_AUDIENCE ?? "leadfair-powersync",
    endpoint: env.POWERSYNC_URL ?? "http://localhost:8792",
  };
}

export async function issueSyncToken(
  cfg: SyncTokenConfig,
  p: Principal,
  visibleEventIds: string[],
  deviceId: string,
  nowS = Math.floor(Date.now() / 1000),
) {
  const managerEvents = p.kind === "user" && MANAGER_ROLES.has(p.role) ? visibleEventIds : [];
  const token = await new SignJWT({
    tid: p.tenantId,
    evs: visibleEventIds,
    mevs: managerEvents,
    tevs: teamViewEvents(p, visibleEventIds),
    did: deviceId,
  })
    .setProtectedHeader({ alg: "HS256", kid: SYNC_KID })
    .setSubject(p.ref)
    .setIssuer(SYNC_ISSUER)
    .setAudience(cfg.audience)
    .setIssuedAt(nowS)
    .setExpirationTime(nowS + SYNC_TOKEN_TTL_S)
    .sign(new Uint8Array(Buffer.from(cfg.secret, "base64url")));
  return { token, expiresAt: new Date((nowS + SYNC_TOKEN_TTL_S) * 1000).toISOString(), endpoint: cfg.endpoint };
}
