// The session context's shape: what screens read from useSession().
import type { AbstractPowerSyncDatabase } from "@powersync/react-native";
import type { Device, LeadRepo, LocalDb, PendingSource } from "@leadfair/capture-core";
import type { SessionApi } from "./client";
import type { LinkOutcome } from "./link";
import type { Preview, RedeemInput } from "./signin";

export type Ending = "expired" | "removed" | "wiped";
export type Notice =
  | { kind: "lostPhone"; pending: number }
  | { kind: "accessEnded"; reason: "expired" | "removed" | "no_workspace" }
  | { kind: "sessionEnded"; pending?: number }
  | { kind: "pending" };

// @relation(US-242, scope=range_start)
/** The sign-out guard sheet: unsent leads are named before anyone signs out. */
export interface Guard {
  open: boolean;
  pending: number;
  sending: boolean;
  sent: number;
  error: "offline" | null;
  sendNow(): Promise<void>;
  signOutAnyway(): Promise<void>;
  cancel(): void;
}
// @relation(US-242, scope=range_end)

export interface SessionState {
  status: "loading" | "signedOut" | "ready";
  wiped: boolean;
  /** the API this phone talks to; "" = a release build without a configured server (setup notice) */
  apiBase: string;
  label: string;
  eventId: string | null;
  db: AbstractPowerSyncDatabase | null;
  local: (LocalDb & PendingSource) | null;
  device: Device | null;
  repo: LeadRepo | null;
  uploading: Set<string>;
  lastSyncAt: Date | null;
  /** the signed-in person's API client (deadline per call), null when signed out */
  api: SessionApi | null;
  notice: Notice | null;
  dismissNotice(): void;
  /** Dev / device-key sign-in (dev and fixture builds only; the store build has no technical fields) */
  signIn(o: { base: string; email?: string; deviceKey?: string }): Promise<void>;
  // @relation(US-122, scope=range_start)
  /** Invite link, join QR (+ name) or e-mail link -> signed in on this phone */
  redeem(o: RedeemInput): Promise<{ eventId: string | null; eventName: string | null }>;
  // @relation(US-122, scope=range_end)
  /** What a link, invite or QR would do (account, workspace, event), before anything happens */
  preview(token: string): Promise<Preview>;
  /** Mail a new sign-in link: "sent" only when the server took it (the phone does not check the account) */
  requestLink(email: string, language: "de" | "en"): Promise<LinkOutcome>;
  /**
   * Sign out. Default "ask": with unsent leads the guard sheet opens and the promise resolves with the choice
   * (true = signed out, false = cancelled). "keep": sign out, the leads stay and upload as this person.
   */
  signOut(o?: { mode?: "ask" | "keep" | "force" }): Promise<boolean>;
  guard: Guard;
  selectEvent(id: string | null): Promise<void>;
}
