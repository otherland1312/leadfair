// @relation(REQ-F-060, REQ-F-062, scope=file)
// Lead push (SPEC-12 push workflow..064): plan, then execute.
//   plan:    map -> required check -> search + score (SPEC-11) per object -> link | create | review
//   execute: organization -> person (linked to it) -> activity (questionnaire summary + consent)
// Idempotency: every write is a journal step `<key>:<role>`. A step is begun before the
// CRM write and committed after it. A begun-but-uncommitted step (crash, timeout, lost response) is
// never blindly repeated: the next attempt searches first (external id, then match keys, activity
// marker) and links what the lost attempt created.
// Review (SPEC-15): a review-band match stops the push before any write. The system never merges
// CRM records (ADR-011); it links (complement-only update) or creates.
// The code is split by phase under sync/: journal, model, plan, execute, account, batch.
export { stepHeld, stepLost, MemoryJournal, type JournalEntry, type StepJournal } from "./sync/journal.ts";
export {
  writtenHash,
  type Role,
  type Resolution,
  type Candidate,
  type SyncRequest,
  type NoteEntryRequest,
  type NoteOutcome,
  type CrmConflict,
  type SyncContext,
  type StepOutcome,
  type ActivityOutcome,
  type SyncOutcome,
} from "./sync/model.ts";
export { planLead } from "./sync/plan.ts";
export { guardOverwrite, activityHash, executeLead, syncLead } from "./sync/execute.ts";
export { accountObjectOf, syncAccount, type AccountOutcome } from "./sync/account.ts";
export { syncMany, type ManyResult } from "./sync/batch.ts";
