// Account recognition and key-account alerts (US-210, US-229) and the phone's push registration (US-249):
// the REST shapes shared by the API, the console and the phone.
import { z } from "zod";

/** Minimum ER score (connector-sdk scoreOrg) for "Customer · owner: …"; below it the phone shows no label (US-210/AC4). */
export const ACCOUNT_MATCH_THRESHOLD = 0.7;
/** The phone's offline cache holds at least this many top accounts (US-210/AC2, AC6). */
export const TOP_ACCOUNTS_MIN = 200;
export const TOP_ACCOUNTS_MAX = 500;
/** Owner cache lifetime (US-210/AC5, US-229 privacy). */
export const OWNER_CACHE_MS = 24 * 3_600_000;

/** Why recognition is off (console line "Customer recognition off: …", US-210/AC7). */
export const AccountOffReason = z.enum(["crm_not_connected", "scope_missing", "crm_down"]);
export type AccountOffReason = z.infer<typeof AccountOffReason>;

/** GET /api/accounts/match: the label for a company / e-mail domain, or nothing. */
export const AccountLabel = z.object({
  /**
   * "matched" shows "Customer · owner: <ownerName>" (an anchored match: e-mail / website domain, or the exact name with
   * city or postcode); "possible" (the company name alone) shows "Possible customer: <accountName>?" with one
   * tap to confirm, no owner, no alert; "none" and "off" show nothing on the phone
   */
  status: z.enum(["matched", "possible", "none", "off"]),
  reason: z.string().nullable(),
  accountName: z.string().nullable(),
  ownerName: z.string().nullable(),
  keyAccount: z.boolean(),
});
export type AccountLabel = z.infer<typeof AccountLabel>;

/** GET /api/accounts/lead/:leadId: the conversation's label plus the key-account alert line (US-229/AC4). */
export const LeadAccountView = AccountLabel.extend({
  /**
   * The capturer's line: "Jonas Weber knows (push)" = "notified", "Petra Schulz was e-mailed" = "emailed",
   * "not reachable"; "teams_paused" = nobody was reached and the Teams card waits on a paused channel;
   * "coming" = the owner answered "I'm coming"; null = no alert for this conversation
   */
  alert: z.enum(["pending", "notified", "emailed", "not_reachable", "teams_paused", "coming"]).nullable(),
  /** The viewer is the account owner (the line reads "Your customer · Nadine is talking to them") */
  viewerIsOwner: z.boolean().default(false),
  /** For the owner only: the colleague who captured it (phone / Teams come from the team list on the phone) */
  capturer: z
    .object({
      userId: z.string(),
      name: z.string().nullable(),
      phone: z.string().nullable().default(null),
      teams: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  /** The key-account signal (the owner's "I'm coming" goes to POST /api/signals/:id/coming) */
  signalId: z.string().nullable().default(null),
});
export type LeadAccountView = z.infer<typeof LeadAccountView>;

/** One row of the phone's offline top-account cache (company name, domain, owner display name only; US-210/AC6). */
export const TopAccount = z.object({
  name: z.string(),
  domain: z.string().nullable(),
  ownerName: z.string().nullable(),
});

/** A CRM field the key-account rule can use (from the connector's field metadata), never a typed API name */
export const AccountField = z.object({
  name: z.string(),
  label: z.string(),
  type: z.string(),
  options: z.array(z.string()),
});
export type AccountField = z.infer<typeof AccountField>;
export type TopAccount = z.infer<typeof TopAccount>;
export const TopAccounts = z.object({
  eventId: z.string(),
  fetchedAt: z.string(),
  /** the cache is deleted on the phone after this instant (event end) */
  validUntil: z.string(),
  status: z.enum(["ok", "off"]),
  reason: z.string().nullable(),
  accounts: z.array(TopAccount),
});
export type TopAccounts = z.infer<typeof TopAccounts>;

/** PUT /api/key-accounts/rule?event= (console, event manager; US-229/AC2). */
export const KeyAccountRuleInput = z
  .object({
    mode: z.enum(["owned", "field", "list"]),
    fieldName: z
      .string()
      .regex(/^[A-Za-z][A-Za-z0-9_.]{0,79}$/)
      .nullable()
      .default(null),
    fieldValue: z.string().trim().min(1).max(200).nullable().default(null),
    /** uploaded list: one company per line, "name" or "name;domain" or a bare domain */
    list: z.array(z.string().trim().min(1).max(300)).max(5000).default([]),
    alertsEnabled: z.boolean().default(true),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.mode === "field" && (!v.fieldName || !v.fieldValue))
      ctx.addIssue({ code: "custom", path: ["fieldName"], message: "a CRM field rule needs a field and a value" });
    if (v.mode === "list" && !v.list.length)
      ctx.addIssue({ code: "custom", path: ["list"], message: "upload at least one account" });
  });
export type KeyAccountRuleInput = z.input<typeof KeyAccountRuleInput>;

/** Notification switches (US-249/AC7): one per kind, all on by default. */
export const PUSH_KINDS = ["handover", "mention", "help", "key_account"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];
export const PushPrefs = z
  .object({ handover: z.boolean(), mention: z.boolean(), help: z.boolean(), key_account: z.boolean() })
  .strict();
export type PushPrefs = z.infer<typeof PushPrefs>;

/** POST /api/push/token (US-249/AC1): the phone registers its token for its device session. */
export const PushTokenInput = z
  .object({
    deviceId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    platform: z.enum(["android", "ios"]),
    token: z
      .string()
      .min(16)
      .max(4096)
      .regex(/^[A-Za-z0-9_:.-]+$/),
    appVersion: z.string().max(40).optional(),
    language: z.enum(["de", "en"]).default("de"),
  })
  .strict();
export type PushTokenInput = z.input<typeof PushTokenInput>;

/** The data a push carries (string values only, FCM data map); tapping opens `url`. Pointer only (US-249/AC3). */
export interface PushData {
  kind: "handover" | "mention" | "help" | "key_account";
  signalId: string;
  /** the conversation (empty for a help request from the Team tab) */
  leadId: string;
  sourceId: string;
  collapseKey: string;
  url: string;
}
