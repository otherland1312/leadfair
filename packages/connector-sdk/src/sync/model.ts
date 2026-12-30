// Types of a push: requests, outcomes, plans and the context a push runs in.
import { createHash } from "node:crypto";
import { ObjectMapping, type ErThresholds, type MappingDoc } from "@leadfair/domain";
import type { Band, MatchScore } from "../er.ts";
import { type CanonicalLead, type MappedObject } from "../mapping.ts";
import type {
  CrmConnector,
  DealInput,
  NoteInput,
  RemotePayload,
  RemoteRef,
  RemoteSchema,
  RemoteValue,
} from "../types.ts";
import type { JournalEntry, StepJournal } from "./journal.ts";

export type Role = "person" | "organization";
/** A human review decision (SPEC-15) for one object of one lead. */
export type Resolution =
  { action: "link"; ref: RemoteRef; overwrite?: string[] } | { action: "create"; allowDuplicate?: boolean };

export interface Candidate {
  ref: RemoteRef;
  /** remote values of the match fields only (shown in the review UI) */
  fields: Record<string, RemoteValue>;
  match: MatchScore;
  band: Band;
  source: "search" | "external_id" | "known_link" | "crm_duplicate_rule" | "decision" | "own_write";
  crmConfidence?: number;
  /** all fetched values (internal: lets the link step skip a second read) */
  record?: Record<string, RemoteValue>;
}

export interface SyncRequest {
  key: string;
  lead: CanonicalLead;
  decisions?: Partial<Record<Role, Resolution>>;
  /** known links of the local contact/organization to remote records (crm_entity_link) */
  hints?: Partial<Record<Role, RemoteRef>>;
  /**
   * Local entity ids (resolved contact / organization). They become the external id written to the
   * CRM and a journal key shared by every report of that entity, so a create whose response was lost
   * is found again even when another report of the same organization runs next. Default: the lead key.
   */
  entityKeys?: Partial<Record<Role, string>>;
  /** remote fields where our value wins over a non-empty CRM value (an admin's explicit edit) */
  overwrite?: Partial<Record<Role, string[]>>;
  // @relation(US-205b, scope=range_start)
  /**
   * `overwrite` targets come from corrections and are ALWAYS guarded. In
   * link(), for the record actually linked, a fresh read of the CRM value is compared with what was
   * written: the overwrite happens only when THIS conversation (req.key) wrote the current CRM value
   * (or created the record and no hash exists: a legacy push). Otherwise the target is a conflict (review
   * item) and stays. Without `written` every guarded target is a conflict (fail safe). Human merge
   * decisions (decisions[role].overwrite) and `force` targets ("use correction") are not guarded.
   */
  written?: (
    ref: RemoteRef,
    targets: readonly string[],
  ) => Promise<{ byTarget: Record<string, { hash: string; lead: string | null }>; createdBy: string | null }>;
  // @relation(US-205b, scope=range_end)
  /** the hash of a written value (default writtenHash; the app passes a keyed HMAC) */
  hash?: (v: RemoteValue | undefined) => string;
  /** targets the CRM admin forced ("use correction"): overwritten without the guard */
  force?: Partial<Record<Role, string[]>>;
  /** every note entry of the conversation, deleted ones included (one CRM note per entry) */
  notes?: NoteEntryRequest[];
  /** the deal of this person and intention; `key` is shared by every conversation that opens it */
  deal?: { key: string; input: DealInput };
  // @relation(US-332, scope=range_start)
  /** "use and send": remote target -> the value the admin chose for this lead (e.g. a valid picklist value) */
  fieldOverrides?: Record<string, RemoteValue>;
  // @relation(US-332, scope=range_end)
}

export interface NoteEntryRequest {
  id: string;
  /** entry version: a higher version than the one written means "edited" */
  version: number;
  deleted: boolean;
  input: NoteInput;
  /** the mirror of the old lead.notes field (origin 'legacy') */
  legacy?: boolean;
}

export interface NoteOutcome {
  id: string;
  ref: RemoteRef | null;
  action: "created" | "updated" | "deleted" | "unchanged" | "skipped" | "removed_in_crm";
}

// @relation(US-205b, scope=range_start)
/** A corrected field whose CRM value changed since we wrote it (someone edited it in the CRM). */
export interface CrmConflict {
  role: Role;
  ref: RemoteRef;
  target: string;
  crmValue: RemoteValue;
  ours: RemoteValue;
}
// @relation(US-205b, scope=range_end)

// @relation(US-205b, scope=range_start)
/** What we wrote to a field, compared after normalisation (CRMs trim and change case). */
export const writtenHash = (v: RemoteValue | undefined) =>
  createHash("sha256")
    .update(
      String(v ?? "")
        .trim()
        .toLowerCase(),
    )
    .digest("hex")
    .slice(0, 32);
// @relation(US-205b, scope=range_end)
export const sameValue = (a: RemoteValue | undefined, b: RemoteValue | undefined) =>
  String(a ?? "")
    .trim()
    .toLowerCase() ===
  String(b ?? "")
    .trim()
    .toLowerCase();
export const blank = (v: RemoteValue | undefined) => v === undefined || v === null || String(v).trim() === "";

export interface SyncContext {
  connector: CrmConnector;
  journal: StepJournal;
  mapping: MappingDoc;
  thresholds?: ErThresholds;
  /** described schema: adds the CRM's required fields to the required check */
  schema?: RemoteSchema;
  now?: () => Date;
}

export interface StepOutcome {
  ref: RemoteRef;
  action: "created" | "updated";
  patched: string[];
  replayed: boolean;
  match?: { score: number; band: Band; source: Candidate["source"]; explanation: string };
  // @relation(US-205b, scope=range_start)
  /** the values written in this step (their hashes are the guard of a later correction) */
  values?: RemotePayload;
  // @relation(US-205b, scope=range_end)
  conflicts?: CrmConflict[];
}

export interface ActivityOutcome {
  ref: RemoteRef;
  replayed: boolean;
  /** rewritten because the conversation changed after the push */
  updated?: boolean;
}

export type SyncOutcome =
  | {
      status: "synced";
      person: StepOutcome;
      organization?: StepOutcome;
      activity?: ActivityOutcome;
      notes?: NoteOutcome[];
      deal?: { ref: RemoteRef; replayed: boolean };
      /** the CRM refused the deal (the conversation itself is synced) */
      dealError?: string;
      conflicts?: CrmConflict[];
      replayed: boolean;
    }
  | { status: "review"; role: Role; object: string; candidates: Candidate[]; reason: string };

export type Plan =
  | { kind: "done"; out: StepOutcome }
  | { kind: "link"; cand: Candidate; overwrite: Set<string> }
  | { kind: "create"; allowDuplicate: boolean; begun: boolean }
  | { kind: "review"; candidates: Candidate[]; reason: string }
  | { kind: "skip" };

export interface LeadPlan {
  req: SyncRequest;
  keys: Record<Role | "activity", string>;
  mapped: { person: MappedObject; organization?: MappedObject };
  om: { person: ObjectMapping; organization?: ObjectMapping };
  person: Plan;
  organization: Plan;
  activity: { state: "committed" | "begun" | "none"; entry?: JournalEntry };
}
