// The frozen sync contract (docs/sync-contract.md). What a device receives, table by table and
// column by column, and which bucket carries it. Later packages are consumers: they read these columns,
// they do not change infra/powersync/sync-rules.yaml or the sync.* projections. A change is a contract
// change (new version, new migration, the contract tests in tests/sync/ updated in the same commit).
//
// The same lists are checked against (a) the sync rules, (b) the projection tables in Postgres,
// (c) the mobile PowerSync schema (apps/mobile/src/powersync/schema.ts uses deviceTables()).

// @relation(US-124, US-246, US-247, scope=range_start)
// 1.1: the consent payload gains `method` and `textVersionId`
// (the one allowed amendment of the frozen 1.0; no table, column or bucket changed).
// 1.2: per-purpose consent evidence and the spoken question in the
// consent payload, a refusal / shown-without-answer history, the `marketing_question` text purpose, and
// `privacy_url` on `consent_texts`, `camera_default` on `events` (migration 0790).
// 1.3: crm_status `csv_only`. 1.4 (migration 0797): `rating` on `events` (the event's
// rating setting); `leads.rating` carries a level key of that scale (A / B / C stay valid, legacy by position).
// 1.5 (migration 0805): `branding` on `events` (the event's effective customer logo + accent).
// 1.6 (migration 0806):
// `team_conversations` gains the last hand-over (handed_by_user_id, handed_by_label, handed_at, handover_note_id);
// upload entity `handover` (§4). Migration 0807: `note_entries.mentions`, table `help_requests`
// (bucket team_help) + upload entities `help_request`, `help_answer`.
export const SYNC_CONTRACT_VERSION = "1.6 (hand-over and team help, 2026-11-30)";
// @relation(US-124, US-246, US-247, scope=range_end)

export type DeviceColumnType = "text" | "integer";
export interface DeviceColumn {
  name: string;
  type: DeviceColumnType;
}
export interface DeviceTable {
  /** output table name on the device (PowerSync) */
  name: string;
  /** the projection the rules read */
  source: string;
  /** columns sent to the device, without `id` (PowerSync's row id) */
  columns: DeviceColumn[];
  /** projection columns used only as bucket keys, never sent */
  hidden: string[];
  /** buckets that carry the table */
  buckets: string[];
  /** device writes produce uploads (CRUD -> POST /api/sync/mutations) */
  uploads?: boolean;
}

const t = (name: string): DeviceColumn => ({ name, type: "text" });
const i = (name: string): DeviceColumn => ({ name, type: "integer" });

/** Own conversations in full (own_leads) and, for managers, every conversation of their events (event_leads). */
export const LEADS_TABLE: DeviceTable = {
  name: "leads",
  source: "sync.lead_v",
  columns: [
    t("tenant_id"),
    t("event_id"),
    t("status"),
    t("source"),
    t("captured_by"),
    t("captured_at"),
    t("completed_at"),
    t("consent"),
    t("notes"),
    t("raw_qr"),
    t("answers"),
    t("first_name"),
    t("last_name"),
    t("email"),
    t("company"),
    t("job_title"),
    t("phone"),
    t("mobile"),
    t("website"),
    t("street"),
    t("city"),
    t("zip"),
    t("country"),
    i("score"),
    t("score_version"),
    t("crm_status"),
    t("crm_reason"),
    i("conflicts"),
    t("field_hlc"),
    t("updated_at"),
    // person dedupe and the team view
    t("person_id"),
    t("rating"),
    t("contact_type"),
    t("intention"),
    t("owner_user_id"),
    t("owner_label"),
    t("visitor_language"),
  ],
  hidden: ["captured_by_principal"],
  buckets: ["own_leads", "event_leads"],
  uploads: true,
};

export const EVENTS_TABLE: DeviceTable = {
  name: "events",
  source: "sync.event_v",
  // 1.2: camera_default = the event's badge-source camera default ('badge' | 'card'; null = not decided)
  // 1.4: rating = the event's rating setting (JSON: enabled, scale, levels best -> worst)
  // 1.5: branding = JSON text {name, light, dark, accent} (PNG shas of /brand/c/<tenant>/<sha>.png; null = leadfair)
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
  hidden: [],
  buckets: ["event_config"],
};

/** Colleagues' conversations, minimal. Never score, rating, type, consent, signature, card image, e-mail, phone, answers. */
export const TEAM_CONVERSATIONS_TABLE: DeviceTable = {
  name: "team_conversations",
  source: "sync.team_conversation_v",
  columns: [
    t("tenant_id"),
    t("event_id"),
    t("person_id"),
    t("person_name"),
    t("company"),
    t("owner_user_id"),
    t("owner_label"),
    t("intention"),
    t("captured_at"),
    t("updated_at"),
    // 1.6: the last hand-over to the current owner (who, when, the note entry written with it); the new owner's phone notifies from it
    t("handed_by_user_id"),
    t("handed_by_label"),
    t("handed_at"),
    t("handover_note_id"),
  ],
  hidden: [],
  buckets: ["team_view"],
};

/** The note log: shared entries of team-visible conversations for the event team (team_notes), every entry for the conversation's own device (own_notes) and the managers (event_notes). */
export const NOTE_ENTRIES_TABLE: DeviceTable = {
  name: "note_entries",
  source: "sync.note_entry_v",
  // @relation(US-246, scope=range_start)
  // 1.6: mentions = JSON array of the mentioned user ids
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
    t("mentions"),
  ],
  // @relation(US-246, scope=range_end)
  hidden: ["conversation_principal", "audience"],
  buckets: ["team_notes", "own_notes", "event_notes"],
  uploads: true,
};

// @relation(US-117, scope=range_start)
/** The published consent / notice texts; the phone shows exactly these (currentConsentText). */
export const CONSENT_TEXTS_TABLE: DeviceTable = {
  name: "consent_texts",
  source: "sync.consent_text_v",
  columns: [t("tenant_id"), t("purpose"), t("language"), t("version"), t("body"), t("valid_from"), t("privacy_url")],
  hidden: [],
  buckets: ["consent_texts"],
};
// @relation(US-117, scope=range_end)

// @relation(US-247, scope=range_start)
/**
 * 1.6: "Need help at the booth" requests of the event team (targets = JSON array of user ids, null =
 * everyone on duty); the first "On my way" sets answered_*. The phone shows open ones (not answered, not expired).
 */
export const HELP_REQUESTS_TABLE: DeviceTable = {
  name: "help_requests",
  source: "sync.help_request_v",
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
  ],
  hidden: [],
  buckets: ["team_help"],
  uploads: true,
};
// @relation(US-247, scope=range_end)

export const DEVICE_TABLES: readonly DeviceTable[] = [
  LEADS_TABLE,
  EVENTS_TABLE,
  TEAM_CONVERSATIONS_TABLE,
  NOTE_ENTRIES_TABLE,
  CONSENT_TEXTS_TABLE,
  HELP_REQUESTS_TABLE,
];

// @relation(US-216-AC1, US-414, scope=range_start)
/** Columns the team view must never carry (the security tests check this list). */
export const TEAM_VIEW_FORBIDDEN = [
  "score",
  "score_version",
  "rating",
  "contact_type",
  "consent",
  "signature",
  "card_image",
  "email",
  "phone",
  "mobile",
  "answers",
  "notes",
  "raw_qr",
  "street",
  "city",
  "zip",
  "ocr_text",
  "captured_by_principal",
] as const;
// @relation(US-216-AC1, US-414, scope=range_end)

/** lead.crm_status values a device can see (DeviceCrmStatus in @leadfair/domain); null = not yet queued. */
export const CRM_STATUS_VALUES = ["pending", "review", "error", "synced", "paused", "csv_only"] as const;

/** Token claims the API puts into the PowerSync token (apps/api/src/sync/token.ts). */
export const TOKEN_CLAIMS = {
  tid: "tenant id",
  sub: "principal ref (user:<uuid> | apikey:<uuid>) = captured_by_principal of own conversations",
  evs: "events in the caller's scope (event_config, own_leads, own_notes)",
  mevs: "events whose conversations the caller sees in full (managers: event_leads)",
  tevs: "events whose team view the caller receives (team.read: team_view, team_notes, team_help)",
  did: "device id the token is bound to",
} as const;

interface TableLike {
  name: string;
  columns: { name: string; type: DeviceColumnType }[];
  localOnly?: boolean;
  uploads?: boolean;
}

/**
 * The device schema: the capture app's tables (capture-core) with the contract's columns merged in,
 * plus the contract tables capture-core does not define yet. Used by apps/mobile/src/powersync/schema.ts.
 */
export function deviceTables<T extends TableLike>(base: readonly T[]): TableLike[] {
  const out: TableLike[] = base.map((b) => ({ ...b, columns: [...b.columns] }));
  for (const c of DEVICE_TABLES) {
    const have = out.find((b) => b.name === c.name);
    if (!have) {
      out.push({ name: c.name, columns: c.columns.map((x) => ({ ...x })), ...(c.uploads ? { uploads: true } : {}) });
      continue;
    }
    for (const col of c.columns) if (!have.columns.some((x) => x.name === col.name)) have.columns.push({ ...col });
  }
  return out;
}

// ---------------------------------------------------------------- person keys (dedupe)

/** Role / shared local parts (migration 0700 `_lc_role_local_parts`; workspaces add more in tenant.settings.personKeyRoleLocalParts). */
export const ROLE_LOCAL_PARTS: readonly string[] = [
  "info",
  "sales",
  "office",
  "kontakt",
  "contact",
  "hello",
  "hallo",
  "marketing",
  "team",
  "mail",
  "service",
  "support",
  "vertrieb",
  "einkauf",
  "noreply",
  "no-reply",
  "donotreply",
  "admin",
  "buero",
  "büro",
  "post",
  "anfrage",
  "anfragen",
  "presse",
  "press",
  "jobs",
  "karriere",
  "career",
  "careers",
  "hr",
  "bewerbung",
  "empfang",
  "zentrale",
  "reception",
  "order",
  "orders",
  "bestellung",
  "billing",
  "invoice",
  "rechnung",
  "buchhaltung",
  "accounting",
  "mailbox",
  "general",
  "enquiries",
  "inquiries",
  "info.de",
  "events",
  "messe",
  "webmaster",
  "kundenservice",
  "customerservice",
  "help",
];

/** Same normalisation as migration 0700 `_lc_norm_text` + lower(): ASCII whitespace trimmed. */
const trimWs = (v: string) => v.replace(/^[ \t\n\r\f\v]+|[ \t\n\r\f\v]+$/g, "");

/**
 * The person key the server stores (person_key.key) and the lookup takes: sha256 hex of
 * "email:<lower(trim(email))>" or "badge:<event id>:<trim(code)>". null when the value gives no key.
 */
export function personKey(kind: "email", value: string): string | null;
export function personKey(kind: "badge", value: string, eventId: string): string | null;
export function personKey(kind: "email" | "badge", value: string, eventId?: string): string | null {
  const v = trimWs(value ?? "");
  if (kind === "email") {
    const e = v.toLowerCase();
    // role / shared addresses are never a person key (same list as migration 0700)
    if (ROLE_LOCAL_PARTS.includes(e.split("@")[0]!)) return null;
    // SQL: e like '%_@_%' (some character before and after an "@")
    return /^[^]+@[^]+$/.test(e) ? sha256Hex(`email:${e}`) : null;
  }
  if (!v || !eventId) return null;
  return sha256Hex(`badge:${eventId}:${v}`);
}

// Pure SHA-256 (FIPS 180-4) over UTF-8, so the key is the same on the phone (no WebCrypto in Hermes) and the server.
const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

export function sha256Hex(input: string): string {
  const msg = utf8(input);
  const bitLen = msg.length * 8;
  const padded = new Uint8Array(((msg.length + 9 + 63) >> 6) << 6);
  padded.set(msg);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 2 ** 32));
  view.setUint32(padded.length - 4, bitLen >>> 0);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getUint32(off + j * 4);
    for (let j = 16; j < 64; j++) {
      const a = w[j - 15]!;
      const b = w[j - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[j] = (w[j - 16]! + s0 + w[j - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let j = 0; j < 64; j++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[j]! + w[j]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }
  return [...h].map((x) => x.toString(16).padStart(8, "0")).join("");
}
