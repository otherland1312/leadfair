// Request authentication: bearer token -> Principal (tenant + role + scopes) or bare Identity
// (verified login without a workspace yet, e.g. right before sign-up).
import type { Actor, Db } from "@leadfair/db";
import { API_KEY_SCOPES, type Role, type Subject } from "@leadfair/policy";
import { isApiKeyShaped, parseApiKey } from "./apikeys.ts";
import type { AuthProvider, Identity } from "./providers.ts";
import { readSession, sessionLive, touchSession } from "./session.ts";
import { isSessionToken } from "./tokens.ts";

export interface Principal extends Subject {
  tenantId: string;
  actor: Actor;
  /** "user:<uuid>" | "apikey:<uuid>" */
  ref: string;
  /** human-readable label for capturedBy defaults */
  label: string;
  // @relation(US-123, US-413, US-411, scope=range_start)
  /**
   * : the membership is ending. The principal may only upload what the
   * device still holds (`lead.capture`), then the app signs out: "expired" (access_until passed),
   * "removed" (member removed, 24 h grace), "wiped" (the session's device was wiped: nothing allowed).
   */
  ending?: "expired" | "removed" | "wiped" | "kept";
  // @relation(US-123, US-413, US-411, scope=range_end)
  /** joined by the event's QR, waiting for approval: captures own leads only, no team view */
  pending?: boolean;
  /** the Core session behind this request (phone or console), if any */
  session?: {
    id: string;
    kind: "device" | "console";
    deviceId: string | null;
    expiresAt: string;
    tenantId: string | null;
    uploadOnly: boolean;
  };
}

/**
 * the principal /v1 authenticated, handed to a console route called in-process by a /v1 console
 * bridge (v1/console.ts) for credentials only /v1 knows (OAuth access tokens). A Hono env key, so no
 * network request can carry it (the node server's env is {incoming, outgoing}).
 */
export const INPROCESS_PRINCIPAL: unique symbol = Symbol("leadfair.inprocess.principal");

export type AuthResult =
  | { kind: "anonymous" }
  | { kind: "invalid" }
  | { kind: "identity"; identity: Identity; memberships: Membership[]; noWorkspace?: boolean }
  | { kind: "principal"; principal: Principal; identity?: Identity; memberships?: Membership[] }
  | { kind: "forbidden_tenant" };

export interface Membership {
  tenantId: string;
  userId: string;
  role: Role;
  eventScopes: string[] | null;
  // @relation(US-123, scope=range_start)
  /** temporary access ends; null = no end */
  accessUntil?: string | null;
  // @relation(US-123, scope=range_end)
  ending?: "expired" | "removed" | null;
  /** joined by QR, not approved yet */
  pending?: boolean;
}

/** What an ending membership may still do: send the leads the phone holds. */
export const DRAIN_SCOPES = ["lead.capture"] as const;
/** a pending join-QR member: own captures, the event, the consent texts; no team view, follow-up or extraction */
export const PENDING_SCOPES = ["tenant.read", "event.read", "lead.capture", "consent_text.read"] as const;

export async function authenticate(
  db: Db,
  providers: AuthProvider[],
  authorization: string | undefined,
  tenantHeader: string | undefined,
): Promise<AuthResult> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!m) return { kind: "anonymous" };
  const token = m[1]!;

  if (isApiKeyShaped(token)) {
    const k = parseApiKey(token);
    if (!k) return { kind: "invalid" };
    const row = (await db.unscoped("select * from auth_api_key($1, $2)", [k.id, k.secretHash], `key:${k.id}`)).rows[0];
    if (!row) return { kind: "invalid" };
    if (tenantHeader && tenantHeader !== row.tenant_id) return { kind: "forbidden_tenant" };
    await db.unscoped("select * from auth_touch_api_key($1)", [k.id], `key:${k.id}`);
    const scopes = (row.scopes as string[]).filter((s) => (API_KEY_SCOPES as readonly string[]).includes(s));
    return {
      kind: "principal",
      principal: {
        kind: "apikey",
        role: "integration",
        tenantId: row.tenant_id,
        eventScopes: row.event_scopes,
        mfa: false,
        scopes,
        actor: { type: "apikey", id: k.id },
        ref: `apikey:${k.id}`,
        label: row.name,
      },
    };
  }

  let identity: Identity | null = null;
  let session: Principal["session"];
  let deviceOfSession: string | null = null;
  let label: string | undefined;
  let wipedSession = false;
  if (isSessionToken(token)) {
    const s = await readSession(db, token);
    // a wipe revokes the device's sessions; such a session may still learn that it was wiped (nothing else)
    wipedSession = !!s && !!s.revokedAt && s.revokeReason === "wiped" && s.expiresAt.getTime() > Date.now();
    if (!s || (!sessionLive(s) && !wipedSession)) return { kind: "invalid" };
    await touchSession(db, s.id);
    identity = { issuer: s.issuer, subject: s.subject, ...(s.email ? { email: s.email } : {}), mfa: s.mfa };
    session = {
      id: s.id,
      kind: s.kind,
      deviceId: s.deviceId,
      expiresAt: s.expiresAt.toISOString(),
      tenantId: s.tenantId,
      uploadOnly: s.uploadOnly,
    };
    deviceOfSession = s.deviceId;
    label = s.displayName ?? undefined;
  } else {
    for (const p of providers) {
      identity = await p.verify(token);
      if (identity) break;
    }
  }
  if (!identity) return { kind: "invalid" };
  const memberships: Membership[] = (
    await db.unscoped(
      "select * from auth_memberships_v2($1, $2)",
      [identity.issuer, identity.subject],
      `idp:${identity.issuer}:${identity.subject}`,
    )
  ).rows.map((r) => ({
    tenantId: r.tenant_id,
    userId: r.user_id,
    role: r.role,
    eventScopes: r.event_scopes,
    accessUntil: r.access_until ? new Date(r.access_until).toISOString() : null,
    ending: r.ending ?? null,
    pending: r.pending === true,
  }));
  // a phone session belongs to the workspace it was opened for; other (or ended) memberships never change that
  const bound = session?.tenantId ?? null;
  let chosen: Membership | undefined;
  if (bound && tenantHeader && tenantHeader !== bound) return { kind: "forbidden_tenant" };
  const want = tenantHeader ?? bound;
  if (want) {
    chosen = memberships.find((x) => x.tenantId === want);
    if (!chosen && bound) {
      // removed longer than the 24 h grace: a bound session still drains its queue as that member
      const o = (
        await db.unscoped(
          "select * from auth_offboarded($1, $2, $3)",
          [bound, identity.issuer, identity.subject],
          `idp:${identity.issuer}:${identity.subject}`,
        )
      ).rows[0];
      if (o)
        chosen = {
          tenantId: bound,
          userId: o.user_id,
          role: o.role,
          eventScopes: o.event_scopes,
          accessUntil: null,
          ending: "removed",
        };
    }
    if (!chosen)
      return bound && !tenantHeader
        ? { kind: "identity", identity, memberships, noWorkspace: true }
        : { kind: "forbidden_tenant" };
  } else {
    // unbound (console, dev, company login): the one active membership, else the only one
    const active = memberships.filter((m) => !m.ending);
    chosen = active.length === 1 ? active[0] : memberships.length === 1 ? memberships[0] : undefined;
  }
  if (!chosen) return { kind: "identity", identity, memberships };
  const base = {
    tenantId: chosen.tenantId,
    eventScopes: chosen.eventScopes,
    actor: { type: "user" as const, id: chosen.userId },
    ref: `user:${chosen.userId}`,
    label: label ?? identity.email ?? identity.subject,
    ...(session ? { session } : {}),
  };
  let ending: Principal["ending"] = chosen.ending ?? (session?.uploadOnly ? "kept" : undefined);
  if (wipedSession) ending = "wiped";
  if (deviceOfSession && ending !== "wiped") {
    const d = (
      await db.read(chosen.tenantId, (q) =>
        q.query("select wipe_requested_at from device where tenant_id = $1 and id = $2", [
          chosen!.tenantId,
          deviceOfSession,
        ]),
      )
    ).rows[0];
    if (d?.wipe_requested_at) ending = "wiped";
  }
  if (ending) {
    // an ending membership keeps its identity (uploads stay attributed to the member) but holds only
    // the drain scope; a wiped device holds nothing. Policy treats scoped principals like keys (no MFA path).
    return {
      kind: "principal",
      identity,
      memberships,
      principal: {
        ...base,
        kind: "apikey",
        role: "booth_staff",
        mfa: false,
        scopes: ending === "wiped" ? [] : [...DRAIN_SCOPES],
        ending,
      },
    };
  }
  if (chosen.pending) {
    return {
      kind: "principal",
      identity,
      memberships,
      principal: {
        ...base,
        kind: "apikey",
        role: "booth_staff",
        mfa: false,
        scopes: [...PENDING_SCOPES],
        pending: true,
      },
    };
  }
  return {
    kind: "principal",
    identity,
    memberships,
    principal: { ...base, kind: "user", role: chosen.role, mfa: identity.mfa },
  };
}
