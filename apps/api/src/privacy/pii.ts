// @relation(REQ-F-102, scope=file)
// Personal-data inventory (SPEC-24): EVERY table in schemas public and sync, classified. The CRM
// list (crm/erasure.ts CRM_PII_PLAN) is merged in. tests/privacy/erasure.int.test.ts fails when a
// table exists that is not listed here (a new migration must classify its tables), and seeds one
// subject into every table, erases it and scans every row of every table for the subject's values.
//   subject       visitor personal data: erased / scrubbed by eraseLead()
//   pseudonymous  ids, hashes, codes or scores only; kept (no values)
//   staff         personal data of workspace members (not visitors): out of a visitor DSAR
//   none          configuration or system data
import { CRM_PII_PLAN } from "../crm/erasure.ts";
import { CONVERSATION_EXPORT, CONVERSATION_PII_PLAN } from "../sync/privacy.ts";
import { IDENTITY_PII_PLAN } from "../auth/privacy.ts";
import { CRM_SYNC_PII_PLAN } from "../crm/privacy.ts";
import { IMPORT_EXPORT, IMPORT_PII_PLAN } from "../import/privacy.ts";
import { REPORT_PII_PLAN } from "../reports/privacy.ts";
import { DRAFT_EXPORT, DRAFT_PII_PLAN } from "../drafts/privacy.ts";

export type PiiClass = "subject" | "pseudonymous" | "staff" | "none";

/** the Art. 15 export section (erasure.ts exportSubject) that holds each subject table's data */
const EXPORT: Record<string, string> = {
  lead: "leads",
  lead_sync: "leads",
  sync_attempt: "syncMessages",
  sync_latency: "syncLatency",
  crm_link: "crmLinks",
  lead_entity: "contacts",
  contact: "contacts",
  organization: "contacts",
  match_key: "matchKeys",
  crm_entity_link: "crmRecords",
  review_item: "reviewItems",
  extraction_run: "aiExtraction",
  conflict_log: "conflictHistory",
  badge_scan: "badgeScans",
  consent_record: "consentRecords",
  email_message: "followUps",
  consent_history: "consentHistory",
  // the device projection of `lead`; its values are the lead's, exported there
  "sync.lead_v": "leads",
  // /v1 export files that hold the subject's leads (metadata; the content is the leads)
  api_export: "apiExports",
  // persons, note entries, team view (apps/api/src/sync/privacy.ts)
  ...CONVERSATION_EXPORT,
  ...IMPORT_EXPORT,
  ...DRAFT_EXPORT, // follow-up drafts
};

const B3_CLASS: Record<keyof typeof CRM_PII_PLAN, PiiClass> = {
  contact: "subject",
  organization: "subject",
  lead_entity: "subject",
  match_key: "subject",
  crm_entity_link: "subject",
  review_item: "subject",
  sync_attempt: "subject",
  lead_sync: "subject",
  sync_latency: "subject",
  crm_link: "subject",
  match_decision: "pseudonymous",
  lead: "subject",
  extraction_run: "subject",
  conflict_log: "subject",
  sync_mutation: "pseudonymous",
  badge_scan: "subject",
  tenant_secret: "none",
  integration: "none",
  tenant: "none",
  event: "none",
  questionnaire: "none",
  api_key: "none",
  crm_schema_cache: "none",
  // (CRM_PII_PLAN entries of the open platform)
  api_export: "subject",
  outbox_event: "pseudonymous",
  webhook_delivery: "pseudonymous",
  webhook_attempt: "pseudonymous",
  webhook_subscription: "none",
  api_idempotency: "pseudonymous",
};

const B4_PLAN: Record<string, { class: PiiClass; how: string }> = {
  // earlier tables CRM_PII_PLAN does not list
  app_user: {
    class: "staff",
    how: "member identities (issuer, subject, e-mail); removed by the IdP / member offboarding, not by a visitor DSAR",
  },
  membership: { class: "staff", how: "member roles; removed with DELETE /api/members/:userId" },
  member_photo: {
    class: "staff",
    how: "a member's optional profile photo (256 px JPEG, no metadata) and who set it; removed by the member, by an admin, and with the membership (DELETE /api/members/:userId, join-QR revoke; FK cascade)",
  },
  questionnaire_version: { class: "none", how: "questionnaire definitions" },
  audit_log: {
    class: "pseudonymous",
    how: "append-only, PII-minimised by construction (ids, field names, counts); verified by the erasure marker scan",
  },
  audit_head: { class: "none", how: "hash-chain head" },
  llm_call: { class: "pseudonymous", how: "token counts and request hashes" },
  device: { class: "staff", how: "device ids and the member who used them" },
  badge_provider_config: { class: "none", how: "provider configuration" },
  oauth_state: { class: "none", how: "OAuth nonces" },
  crm_mapping: { class: "none", how: "mapping documents" },
  crm_rate_limit: { class: "none", how: "token buckets" },
  tenant_key: { class: "none", how: "wrapped data keys" },
  // billing, privacy and follow-up
  licence: { class: "none", how: "licences" },
  seat_assignment: { class: "staff", how: "which member holds a seat" },
  billing_account: { class: "none", how: "Stripe customer id" },
  billing_invoice: { class: "none", how: "invoice metadata (Stripe holds the billing contact)" },
  stripe_event: { class: "none", how: "webhook idempotency" },
  usage_event: { class: "pseudonymous", how: "meters keyed by lead id; no values" },
  device_activity: { class: "staff", how: "device ids per event-day" },
  consent_notice: { class: "none", how: "notice texts" },
  consent_record: {
    class: "subject",
    how: "incl. the DOI evidence (confirm time, IP, languages, recipient hash); kept for the lifetime of the lead as Art. 7 (1) proof, deleted with it (the suppression hash remains)",
  },
  retention_policy: { class: "none", how: "policy" },
  dsar_request: { class: "pseudonymous", how: "keyed subject hash + masked hint + counts; no lookup value" },
  suppression: { class: "pseudonymous", how: "keyed e-mail hashes (erased, unsubscribed)" },
  crm_erasure: { class: "pseudonymous", how: "remote record ids and results (kept as erasure evidence)" },
  email_template: { class: "none", how: "templates" },
  email_asset: { class: "none", how: "brochures" },
  email_message: { class: "subject", how: "sent copies; deleted with the lead" },
  setup_state: { class: "none", how: "wizard progress (test lead id)" },
  // billing and consent hardening (0401)
  licence_payment: { class: "none", how: "Stripe payment ids of licences" },
  billing_alert: { class: "none", how: "billing cases for an admin" },
  seat_block: { class: "staff", how: "members whose seat an admin removed" },
  consent_history: {
    class: "subject",
    how: "append-only consent changes incl. the DOI click (IP, page language, message id) as Art. 7 (1) proof; kept for the lifetime of the lead, deleted with it",
  },
};

// open-platform tables CRM_PII_PLAN does not list (0501)
const OPEN_PLATFORM_PII_PLAN: Record<string, { class: PiiClass; how: string }> = {
  webhook_secret: { class: "none", how: "sealed retired signing secrets of a subscription" },
};

// schema `sync` of the main database, mirrored 1:1 into the sync
// database `<db>_sync` by the `sync_feed` subscription. Keys are schema-qualified. Erasure reaches both
// through the lead/event triggers: a tombstoned or deleted lead leaves sync.lead_v, and the feed
// replicates the delete (tests/privacy/erasure.int.test.ts scans both databases).
const S1_PLAN: Record<string, { class: PiiClass; how: string }> = {
  "sync.lead_v": {
    class: "subject",
    how: "device projection of lead (contact, notes, consent, raw QR, answers); the row leaves with the tombstone, in <db> and <db>_sync",
  },
  "sync.event_v": { class: "none", how: "device projection of event (names, dates, questionnaire)" },
};

// mail, DOI, works council (0720)
const MAIL_PII_PLAN: Record<string, { class: PiiClass; how: string }> = {
  sending_domain: { class: "none", how: "tenant sending domain and its sealed DKIM key" },
  mail_policy: { class: "none", how: "DOI timing, reminder, expiry, notice option" },
  mail_event: { class: "pseudonymous", how: "bounce/complaint class per message id; no address, no provider text" },
  crm_consent_update: { class: "pseudonymous", how: "lead id + change + result of the CRM consent field update" },
  analytics_setting: { class: "none", how: "per-person statistics switch" },
  mail_ref: {
    class: "pseudonymous",
    how: "message id, lead id, keyed recipient hash per sent mail (unsubscribe works after copy retention); deleted with the lead",
  },
};

// @relation(US-124, scope=range_start)
// Migration 0805: the workspace's logo files and accent colour; `created_by` / `updated_by` name the admin
const CB_PII_PLAN: Record<string, { class: PiiClass; how: string }> = {
  brand_asset: {
    class: "staff",
    how: "logo files of the workspace (SVG / PNG bytes) and the admin who uploaded them; no visitor data",
  },
  brand_logo: { class: "staff", how: "which logo the workspace or an event shows, and the admin who set it" },
  brand_setting: { class: "staff", how: "the workspace's accent colour and the admin who set it" },
};
// @relation(US-124, scope=range_end)

// Booth signal outbox (migration 0810). Pointer only: ids, the colleague's first name and a dedupe key;
// the company a channel shows is read from the live conversation at delivery time (erased conversation -> nothing sent)
const SIGNAL_PII_PLAN: Record<string, { class: PiiClass; how: string }> = {
  booth_signal: {
    class: "staff",
    how: "booth signals (hand-over, mention, help, key-account, top lead): ids, recipients (member ids), the colleague's first name; no visitor data, delivery skips erased conversations",
  },
  booth_signal_delivery: {
    class: "pseudonymous",
    how: "delivery state per signal and channel (status, attempts, error class)",
  },
  teams_channel: {
    class: "staff",
    // @relation(US-261, scope=range_start)
    how: "a Teams Workflows channel: name, sealed flow URL (a secret, last 6 characters shown), card types, status; created_by = the member who set it up; deleted with DELETE /api/teams/channels/:id",
    // @relation(US-261, scope=range_end)
  },
  teams_post: {
    class: "pseudonymous",
    how: "Teams card outbox per channel: ids (signal, event), kind, day, delivery state; cards are rendered at send time, an erased conversation sends nothing",
  },
  // push tokens and switches, sends, opens, account recognition and key-account rule (0811, 0812)
  push_token: {
    class: "staff",
    how: "a member's FCM / APNs token per device (session, platform, app language); deleted on sign-out, wipe, removal, access end",
  },
  push_pref: { class: "staff", how: "a member's notification switches (kinds switched off)" },
  push_send: {
    class: "pseudonymous",
    how: "send state per signal and device (status, attempts, provider message id, error code)",
  },
  booth_signal_open_count: {
    class: "none",
    // @relation(US-229-AC6, scope=range_start)
    how: "opened counts per event, kind and day (no signal, no person)",
    // @relation(US-229-AC6, scope=range_end)
  },
  lead_account: {
    class: "pseudonymous",
    how: "the customer CRM's account id, name, domain and owner id matched to a conversation; deleted with the conversation and when it is erased (trigger 0812)",
  },
  account_owner: {
    class: "staff",
    how: "CRM account owner display name + e-mail (the customer's employees), 24 h cache per event, swept hourly",
  },
  key_account_rule: {
    class: "none",
    how: "per-event key-account rule (mode, CRM field condition, uploaded account names / domains), alert switch",
  },
};

/** table -> class + what erasure does with it */
const MERGED: Record<string, { class: PiiClass; how: string }> = {
  ...Object.fromEntries(
    Object.entries(CRM_PII_PLAN).map(([t, how]) => [t, { class: B3_CLASS[t as keyof typeof CRM_PII_PLAN], how }]),
  ),
  ...B4_PLAN,
  ...OPEN_PLATFORM_PII_PLAN,
  ...S1_PLAN,
  ...CONVERSATION_PII_PLAN,
  ...MAIL_PII_PLAN,
  // sessions, invites, join codes, MFA (0730) (apps/api/src/auth/privacy.ts)
  ...IDENTITY_PII_PLAN,
  ...CRM_SYNC_PII_PLAN,
  ...IMPORT_PII_PLAN,
  ...CB_PII_PLAN,
  ...SIGNAL_PII_PLAN,
  ...REPORT_PII_PLAN,
  ...DRAFT_PII_PLAN, // (0830): follow-up drafts (apps/api/src/drafts/privacy.ts)
};
export const PII_PLAN: Record<string, { class: PiiClass; how: string; export?: string }> = Object.fromEntries(
  Object.entries(MERGED).map(([t, v]) => [t, EXPORT[t] ? { ...v, export: EXPORT[t] } : v]),
);

/** Tables outside the inventory by design (no tenant data). */
export const PII_EXEMPT = ["schema_migrations"] as const;
