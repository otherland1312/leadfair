// Local replica schema of the capture app (SPEC-01 "Data owned"). The Expo app turns this into a
// PowerSync Schema; the tests turn it into plain SQLite tables with the same CRUD-capture
// triggers PowerSync installs. One definition, so both run the same SQL.
//
// Synced tables are filled by PowerSync from the sync rules (infra/powersync/sync-rules.yaml):
//   leads   own leads (booth staff) or all event leads (managers); card images are never downloaded
//   events  the events of the user's scope, with the questionnaire definition denormalised
// Local-only tables never leave the device:
//   sync_issues  mutations the server refused for good, kept with their payload (nothing is lost)
//   local_kv     device id, HLC state, measured clock offset, selected event

export type ColumnType = "text" | "integer";
export interface ColumnDef {
  name: string;
  type: ColumnType;
}
export interface TableDef {
  name: string;
  columns: ColumnDef[];
  localOnly?: boolean;
  /** columns the device writes; a write produces a CRUD entry for upload */
  uploads?: boolean;
}

const t = (name: string): ColumnDef => ({ name, type: "text" });
const i = (name: string): ColumnDef => ({ name, type: "integer" });

/** Contact columns <-> domain ContactFields keys (sync path `contact.<key>`). */
export const CONTACT_COLUMNS = {
  first_name: "firstName",
  last_name: "lastName",
  email: "email",
  company: "company",
  job_title: "jobTitle",
  phone: "phone",
  mobile: "mobile",
  website: "website",
  street: "street",
  city: "city",
  zip: "zip",
  country: "country",
} as const;
export type ContactColumn = keyof typeof CONTACT_COLUMNS;

/** Scalar device-writable columns <-> sync paths. `answers` is a map and handled separately. */
export const SCALAR_COLUMNS = {
  event_id: "eventId",
  source: "source",
  captured_by: "capturedBy",
  captured_at: "capturedAt",
  completed_at: "completedAt",
  deleted_at: "deletedAt",
  status: "status",
  consent: "consent",
  notes: "notes",
  card_image: "cardImage",
  raw_qr: "rawQr",
  // conversation fields (sync contract §4: LWW paths; the toast's RatingSegment / TypeChip write them)
  rating: "rating",
  contact_type: "contactType",
  visitor_language: "visitorLanguage",
} as const;
/** Columns holding JSON text locally (objects on the wire). */
export const JSON_COLUMNS = new Set(["consent", "answers"]);

export const LEADS: TableDef = {
  name: "leads",
  uploads: true,
  columns: [
    t("tenant_id"),
    ...Object.keys(SCALAR_COLUMNS).map(t),
    ...Object.keys(CONTACT_COLUMNS).map(t),
    t("answers"),
    // server-owned, read-only on the device
    i("score"),
    t("score_version"),
    t("crm_status"),
    t("crm_reason"),
    i("conflicts"),
    t("field_hlc"),
    t("updated_at"),
    // device bookkeeping: clocks of the last local write {m: mutation id, c: {path: hlc}, b: {path: base hlc}}
    t("edit_meta"),
  ],
};

export const EVENTS: TableDef = {
  name: "events",
  columns: [
    t("tenant_id"),
    t("slug"),
    t("name"),
    t("starts_on"),
    t("ends_on"),
    t("questionnaire"),
    t("questionnaire_version_id"),
    t("camera_default"),
    t("rating"),
    t("branding"),
  ],
};

export const SYNC_ISSUES: TableDef = {
  name: "sync_issues",
  localOnly: true,
  columns: [t("lead_id"), t("code"), t("reason"), t("payload"), t("at")],
};

export const LOCAL_KV: TableDef = {
  name: "local_kv",
  localOnly: true,
  columns: [t("value")],
};

// @relation(REQ-F-036, scope=range_start)
/**
 * Capture bookkeeping, one row per card capture (id = lead id), never uploaded: the encrypted
 * image ref, the on-device OCR text and the provisional fields parsed from it (never written to the
 * synced lead), values applied from the server, suggestions, retry state, undo time.
 */
export const CAPTURE_META: TableDef = {
  name: "capture_meta",
  localOnly: true,
  columns: [
    t("image_uri"),
    i("cropped"),
    t("ocr_text"),
    t("provisional"),
    t("suggestions"),
    t("server"),
    i("online_at_capture"),
    i("captured_ms"),
    i("image_attached"),
    i("ocr_sent_ms"),
    t("applied"),
    i("attempts"),
    i("next_try_ms"),
    i("undone_ms"),
  ],
};
// @relation(REQ-F-036, scope=range_end)

/**
 * The note log (sync contract §2/§4): the contract's `note_entries` columns, plus the device's
 * `edit_meta` (clocks of the last local write, like `leads.edit_meta`; never on the server). A local
 * write lands in the upload queue; the uploader turns it into `entity: "note_entry"` mutations.
 */
export const NOTE_ENTRIES: TableDef = {
  name: "note_entries",
  uploads: true,
  columns: [
    t("tenant_id"),
    t("lead_id"),
    t("event_id"),
    t("author_user_id"),
    t("author_label"),
    t("body"),
    t("created_at"),
    t("hlc"),
    t("edited_at"),
    t("updated_at"),
    t("edit_meta"),
    t("mentions"),
  ],
};

// @relation(US-247, scope=range_start)
/**
 * The event team's "Need help at the booth" requests (contract columns) plus `edit_meta` = the queued
 * mutation of the last local write (a new request, or "On my way"); help.ts.
 */
export const HELP_REQUESTS: TableDef = {
  name: "help_requests",
  uploads: true,
  columns: [
    t("tenant_id"),
    t("event_id"),
    t("lead_id"),
    t("requester_user_id"),
    t("requester_label"),
    t("topic"),
    t("targets"),
    t("created_at"),
    t("expires_at"),
    t("answered_by_user_id"),
    t("answered_by_label"),
    t("answered_at"),
    t("edit_meta"),
  ],
};
// @relation(US-247, scope=range_end)

// @relation(US-241, scope=range_start)
/**
 * Queued hand-overs (upload only: no bucket downloads it, so PowerSync drops a row once the server
 * took it). `payload` = the `entity: "handover"` mutation as built offline (handover.ts).
 */
export const HANDOVERS: TableDef = {
  name: "handovers",
  uploads: true,
  columns: [t("lead_id"), t("to_user_id"), t("to_label"), t("note"), t("created_at"), t("payload")],
};
// @relation(US-241, scope=range_end)

export const TABLES: TableDef[] = [
  LEADS,
  EVENTS,
  SYNC_ISSUES,
  LOCAL_KV,
  CAPTURE_META,
  NOTE_ENTRIES,
  HANDOVERS,
  HELP_REQUESTS,
];

/** A note entry as stored locally. */
export interface NoteRow {
  id: string;
  tenant_id: string | null;
  lead_id: string;
  event_id: string | null;
  author_user_id: string | null;
  author_label: string | null;
  body: string;
  created_at: string;
  hlc: string;
  edited_at: string | null;
  updated_at: string | null;
  edit_meta: string | null;
  // @relation(US-246, scope=range_start)
  /** JSON array of mentioned user ids */
  mentions?: string | null;
  // @relation(US-246, scope=range_end)
}

/** A lead row as stored locally (all columns nullable as in SQLite). */
export interface LeadRow {
  id: string;
  tenant_id: string | null;
  event_id: string;
  source: string;
  status: string | null;
  captured_by: string;
  captured_at: string;
  completed_at: string | null;
  deleted_at: string | null;
  consent: string | null;
  notes: string | null;
  card_image: string | null;
  raw_qr: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  company: string | null;
  job_title: string | null;
  phone: string | null;
  mobile: string | null;
  website: string | null;
  street: string | null;
  city: string | null;
  zip: string | null;
  country: string | null;
  answers: string | null;
  score: number | null;
  score_version: string | null;
  crm_status: string | null;
  crm_reason: string | null;
  conflicts: number | null;
  field_hlc: string | null;
  updated_at: string | null;
  edit_meta: string | null;
  // conversation columns (sync contract 1.x)
  rating?: string | null;
  contact_type?: string | null;
  visitor_language?: string | null;
  person_id?: string | null;
  intention?: string | null;
  owner_user_id?: string | null;
  owner_label?: string | null;
}

export interface EventRow {
  id: string;
  tenant_id: string | null;
  slug: string | null;
  name: string;
  starts_on: string | null;
  ends_on: string | null;
  questionnaire: string | null;
  questionnaire_version_id: string | null;
  /** sync contract 1.2: the event's badge-source camera default, null = not decided */
  camera_default?: "badge" | "card" | null;
  /** sync contract 1.4: the event's rating setting as JSON text; null (older server) = the default (on, Hot / Warm / Cold) */
  rating?: string | null;
  /** sync contract 1.5: the event's effective customer branding as JSON text, null = leadfair */
  branding?: string | null;
}
