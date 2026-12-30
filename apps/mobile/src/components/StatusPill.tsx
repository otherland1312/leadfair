// @relation(REQ-F-037, scope=file)
// Status pill (status-pill.md): kept for existing callers; renders the v0.2 SyncStatus from the
// app's lead status. New code uses <SyncStatus state=… /> directly.
import type { LeadStatus } from "@leadfair/capture-core";
import { SyncStatus } from "./SyncStatus";
import { syncStateOf, underlyingState } from "./model/sync";

/** `crmError`: the row's crm_status is "error" (shown to the booth as the calm "CRM paused"). */
export function StatusPill({
  status,
  missing,
  crmError,
}: {
  status: LeadStatus;
  missing?: number;
  crmError?: boolean;
}) {
  const state = syncStateOf(status, { missing, crmError });
  return (
    <SyncStatus
      state={state}
      count={state === "needs" ? missing : undefined}
      under={state === "needs" ? underlyingState(status) : undefined}
    />
  );
}
