// Domain schemas: single source for API contract, sync payloads and (later) MCP tool schemas.
// SPEC: ADR-001 (shared `domain` package)
import { z } from "zod";

/**
 * Global input limits: the caps every capture path already applied (sync contract `contact.*` 500,
 * /v1 ContactInput 500, CSV import cells 500, the phone's fields maxLength 500) now hold for the domain schema too,
 * so the device PUT /api/leads, the setup test lead and the import's Lead.parse refuse what the others refuse, and
 * server-side writers (card extraction) cut to the same length. Free text: notes 10 000 (/v1), answers 10 000.
 */
export const INPUT_LIMITS = {
  contactField: 500,
  notes: 10_000,
  answerText: 10_000,
  answerItems: 100,
  answerItem: 500,
  answerKey: 200,
  rawQr: 10_000,
} as const;
const contactField = () => z.string().max(INPUT_LIMITS.contactField).optional();
export const ContactFields = z.object({
  firstName: contactField(),
  lastName: contactField(),
  email: contactField(),
  company: contactField(),
  jobTitle: contactField(),
  phone: contactField(),
  mobile: contactField(),
  website: contactField(),
  street: contactField(),
  city: contactField(),
  zip: contactField(),
  country: contactField(),
});
export type ContactFields = z.infer<typeof ContactFields>;
export const CONTACT_FIELD_KEYS = Object.keys(ContactFields.shape) as (keyof ContactFields)[];

// @relation(REQ-F-026, REQ-F-022, REQ-F-023, scope=range_start)
// Manual entry, QR/vCard, card scan, badge (resolved by a provider)
export const CaptureSource = z.enum(["card", "qr", "manual", "badge"]);
// @relation(REQ-F-026, REQ-F-022, REQ-F-023, scope=range_end)
export type CaptureSource = z.infer<typeof CaptureSource>;

// @relation(REQ-F-011, REQ-F-012, scope=range_start)
// --- Questionnaire ---
export const Condition = z.object({
  question: z.string(),
  equals: z.union([z.string(), z.boolean()]).optional(),
  includes: z.string().optional(), // for multi-select answers
});
// @relation(REQ-F-011, REQ-F-012, scope=range_end)
export type Condition = z.infer<typeof Condition>;

export const Question = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(["text", "single", "multi", "boolean", "number"]),
  options: z.array(z.string()).optional(),
  required: z.boolean().optional(), // blocks completion and export
  important: z.boolean().optional(), // warns only
  showIf: z.array(Condition).optional(), // all conditions must hold (AND)
  // @relation(US-112, scope=range_start)
  // This single-choice question is the conversation's intention (at most one per questionnaire)
  intention: z.boolean().optional(),
  // @relation(US-112, scope=range_end)
});
export type Question = z.infer<typeof Question>;

// @relation(REQ-F-040, scope=range_start)
// rule-based score: weights per answer value
export const ScoreRule = z.object({
  question: z.string(),
  equals: z.union([z.string(), z.boolean()]).optional(),
  includes: z.string().optional(),
  points: z.number(),
});
// @relation(REQ-F-040, scope=range_end)
export type ScoreRule = z.infer<typeof ScoreRule>;

export const Questionnaire = z
  .object({
    id: z.string(),
    title: z.string(),
    questions: z.array(Question),
    scoreRules: z.array(ScoreRule).default([]),
  })
  .superRefine((q, ctx) => {
    // @relation(US-112-AC2, scope=range_start)
    // Exactly one question carries the intention flag when any does, and it is single-choice
    const flagged = q.questions.map((x, i) => [x, i] as const).filter(([x]) => x.intention === true);
    // @relation(US-112-AC2, scope=range_end)
    if (flagged.length > 1)
      ctx.addIssue({
        code: "custom",
        path: ["questions", flagged[1]![1], "intention"],
        message: "only one question can be the intention",
      });
    for (const [x, i] of flagged)
      if (x.type !== "single")
        ctx.addIssue({
          code: "custom",
          path: ["questions", i, "intention"],
          message: "the intention question must be single-choice",
        });
  });
export type Questionnaire = z.infer<typeof Questionnaire>;

export const AnswerValue = z.union([
  z.string().max(INPUT_LIMITS.answerText),
  z.boolean(),
  z.number(),
  z.array(z.string().max(INPUT_LIMITS.answerItem)).max(INPUT_LIMITS.answerItems),
]);
export type AnswerValue = z.infer<typeof AnswerValue>;
export const Answers = z.record(z.string().max(INPUT_LIMITS.answerKey), AnswerValue);
export type Answers = z.infer<typeof Answers>;

export const EventConfig = z.object({
  id: z.string(),
  name: z.string(),
  questionnaire: Questionnaire,
});
export type EventConfig = z.infer<typeof EventConfig>;

// --- Lead (a "report" in snapaddy terms) ---
/** Staff recorded a spoken yes, the visitor ticked on the visitor screen, or a plain checkbox (older apps). */
export const ConsentMethod = z.enum(["spoken", "visitor_screen", "checkbox"]);
export type ConsentMethod = z.infer<typeof ConsentMethod>;
/**
 * Sync contract 1.2: the evidence of one purpose, as the phone recorded it.
 * `given: null` = the visitor screen was shown and given back without an answer (no refusal).
 * `question` = the spoken question staff read aloud (published `marketing_question` text, or the app's
 * built-in one with `builtin: true`).
 */
export const ConsentLanguage = z.enum(["de", "en"]);
export const ConsentQuestionRef = z.object({
  version: z.string().min(1).max(64),
  language: ConsentLanguage,
  textVersionId: z.uuid().optional(),
  builtin: z.boolean(),
});
export const ConsentPurposeEvidence = z.object({
  given: z.boolean().nullable(),
  method: z.enum(["spoken", "visitor_screen"]),
  version: z.string().min(1).max(64),
  language: ConsentLanguage,
  textVersionId: z.uuid().optional(),
  at: z.string().max(64),
  question: ConsentQuestionRef.optional(),
});
export type ConsentPurposeEvidence = z.infer<typeof ConsentPurposeEvidence>;
export const ConsentPurposes = z.object({
  marketing_email: ConsentPurposeEvidence.optional(),
  partner_sharing: ConsentPurposeEvidence.optional(),
});

export const Consent = z.object({
  marketingEmail: z.boolean(), // UWG §7: prior consent for marketing email
  capturedAt: z.string(),
  noticeVersion: z.string(),
  // @relation(REQ-F-100, scope=range_start)
  // Language of the consent text shown, optional partner sharing, visitor signature
  // (SVG path data drawn on the device). Optional, so older payloads stay valid.
  language: z.string().min(2).max(10).optional(),
  // @relation(REQ-F-100, scope=range_end)
  partnerShare: z.boolean().optional(),
  signature: z.string().max(60_000).optional(),
  // Sync contract 1.1: how the consent was obtained and which published text
  // version (`consent_text_published.id` = `consent_notice.id`) the phone showed. The server stores both
  // in consent_record (`method`, `text_version_id`, 0720); the recorder is always the authenticated
  // uploader, never a device field. Optional, so older apps stay valid (the server then falls back to
  // checkbox/signature and the noticeVersion + language lookup).
  method: ConsentMethod.optional(),
  textVersionId: z.uuid().optional(),
  // Sync contract 1.2: per-purpose evidence. When present, the server writes each purpose's
  // record from its own entry, and only when that entry changed (0790 `_lc_consent_records`); the
  // top-level fields above stay the legacy view of the marketing answer for older readers.
  purposes: ConsentPurposes.optional(),
});
export type Consent = z.infer<typeof Consent>;

// @relation(REQ-F-062, scope=range_start)
export const Lead = z.object({
  id: z.uuid(), // client-generated; doubles as idempotency key
  eventId: z.string(),
  source: CaptureSource,
  contact: ContactFields,
  answers: Answers,
  consent: Consent.optional(),
  notes: z.string().max(INPUT_LIMITS.notes).optional(),
  capturedBy: z.string(),
  capturedAt: z.string(),
  completedAt: z.string().optional(),
  cardImage: z.string().optional(), // data URL; present until extraction ran
  ocrText: z.string().max(10_000).optional(), // device OCR of the card (passed to the backfill)
  locale: z.string().max(35).optional(), // device locale (country hint for phone numbers)
  rawQr: z.string().max(INPUT_LIMITS.rawQr).optional(),
  scoreOverride: z.object({ score: z.number().min(0).max(100), reason: z.string().min(1) }).optional(),
});
// @relation(REQ-F-062, scope=range_end)
export type Lead = z.infer<typeof Lead>;

// @relation(US-206-AC2, scope=range_start)
export type SyncState =
  | { status: "pending" }
  | { status: "synced"; crmId: string; action: "created" | "updated"; at: string }
  | { status: "error"; reason: string; attempts: number; at: string }
  // A possible duplicate waits for a human decision (SPEC-15 review queue)
  | { status: "review"; reason: string; at: string }
  // A conversation without a person and no matching CRM account: final, in the CSV export
  | { status: "csv_only"; reason: string; at: string };
// @relation(US-206-AC2, scope=range_end)

// --- CRM mapping (SPEC-12) ---
export * from "./crm.ts";
// --- person vs conversation, note log, team view ---
export * from "./conversation.ts";
// --- booth signals and the SignalChannel interface ---
export * from "./signal.ts";
// --- account recognition, key-account alerts, push registration ---
export * from "./account.ts";
