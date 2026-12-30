// @relation(REQ-F-037, scope=file)
// Map the app's lead status (capture-core) onto the shared sync vocabulary. Pure: node-tested.
import { SYNC_STATE, NEEDS_ANSWERS, type Lang, type SyncState } from "@leadfair/design-tokens/vocab";
import { format } from "@leadfair/design-tokens/format";

/** capture-core LeadStatus, repeated here as a string union so this file stays dependency-free. */
export type AppLeadStatus = "local" | "queued" | "syncing" | "synced" | "crm" | "error";

/**
 * on phone: not yet on the server (local draft, queued, uploading); sent: server has it; in CRM;
 * needs you: answers missing or a change the server refused; paused: the CRM is unreachable or rejected the
 * lead. A CRM error is the office's job: the booth sees the calm "CRM paused", never "Needs you" and
 * never a red bar. `crmError` = the row's crm_status is "error".
 */
export function syncStateOf(
  status: AppLeadStatus,
  opts: { missing?: number; crmPaused?: boolean; crmError?: boolean } = {},
): SyncState {
  if (status === "error" && opts.crmError) return "paused";
  if (status === "error") return "needs";
  if (opts.missing && opts.missing > 0) return "needs";
  if (status === "crm") return "crm";
  if (status === "synced") return opts.crmPaused ? "paused" : "sent";
  return "local";
}

/** The sync state under a "needs" pill (where the lead is), for its icon. */
export function underlyingState(status: AppLeadStatus, opts: { crmPaused?: boolean } = {}): SyncState {
  return syncStateOf(status === "error" ? "synced" : status, { crmPaused: opts.crmPaused });
}

/** The word on the phone pill: "Needs 2 answers" when a count is known. */
export function syncLabel(state: SyncState, lang: Lang, count?: number): string {
  if (state === "needs" && count && count > 0) return format(lang, NEEDS_ANSWERS[lang], { n: count });
  return SYNC_STATE[state].label[lang].phone;
}
