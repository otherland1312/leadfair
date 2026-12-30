// @relation(US-122, scope=file)
// Sign-in outcomes the login screen can name (never a raw stack), and the redeem call for the three kinds of
// sign-in token: an invite link, the event's join QR (+ the person's name) or an e-mail link.
import { HttpError } from "@leadfair/capture-core";
import { Unreachable, errorBody, type SessionApi } from "./client.ts";

export type SignInReason =
  | "offline"
  | "timeout"
  | "busy"
  | "expired"
  | "used"
  | "invalid"
  | "full"
  | "noMembership"
  | "chooseWorkspace"
  | "failed";

/** What a link, invite or QR would do (account, workspace, event), shown before anything happens. */
export interface Preview {
  kind: "invite" | "join" | "link";
  account: string | null;
  workspace: string | null;
  event: string | null;
  expired: boolean;
}

/** Sign-in failed with a reason the screen can name. */
export class SignInError extends Error {
  readonly reason: SignInReason;
  readonly inviter?: string;
  workspaces?: { tenantId: string; name: string | null }[];
  constructor(reason: SignInReason, message: string, inviter?: string) {
    super(message);
    this.reason = reason;
    if (inviter) this.inviter = inviter;
  }
}

/** Map a failed sign-in call onto a reason the login screen names. */
export function signInReason(e: unknown): SignInError {
  if (e instanceof SignInError) return e;
  if (e instanceof Unreachable) return new SignInError(e.offline ? "offline" : "timeout", e.message);
  if (e instanceof HttpError) {
    const b = errorBody(e);
    const code = b.error ?? "";
    if (/expired/.test(code)) return new SignInError("expired", code, b.inviter);
    if (/used/.test(code)) return new SignInError("used", code, b.inviter);
    if (code === "join_full") return new SignInError("full", code);
    if (code === "choose_workspace") {
      const err = new SignInError("chooseWorkspace", code);
      err.workspaces = b.workspaces ?? [];
      return err;
    }
    if (code === "no_membership" || code === "invite_revoked") return new SignInError("noMembership", code, b.inviter);
    if (e.status === 410 || e.status === 400) return new SignInError("invalid", code || e.message, b.inviter);
    if (e.status === 429) return new SignInError("busy", code);
  }
  return new SignInError("failed", (e as Error)?.message ?? "sign-in failed");
}

export interface RedeemInput {
  invite?: string;
  join?: string;
  name?: string;
  link?: string;
  tenantId?: string;
}

export interface Redeemed {
  token: string;
  label: string;
  tenantId?: string;
  /** the person has leads from another phone that are not sent yet */
  pending?: boolean;
  event: { id: string; name: string } | null;
  /** this person's previous phone still had unsent leads (lost or replaced phone) */
  previous?: { pending: number };
}

/** Turn a sign-in token into a Core session bound to `deviceId` (no auth header: the token is the credential). */
export function redeemToken(pub: SessionApi, o: RedeemInput, deviceId: string): Promise<Redeemed> {
  if (o.invite) return pub.post<Redeemed>("/api/auth/invite/redeem", { token: o.invite, device: deviceId });
  if (o.join)
    return pub.post<Redeemed>("/api/auth/join/redeem", {
      token: o.join,
      device: deviceId,
      name: (o.name ?? "").trim(),
    });
  return pub.post<Redeemed>("/api/auth/link/redeem", {
    token: o.link,
    device: deviceId,
    ...(o.tenantId ? { tenantId: o.tenantId } : {}),
  });
}
