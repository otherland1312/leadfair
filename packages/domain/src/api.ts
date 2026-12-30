// Public API contract (SPEC-17, ADR-001): the request and response schemas of the `/v1` REST API.
// The OpenAPI 3.1 document is generated from these schemas (apps/api/src/v1/openapi.ts), and the
// MCP server (SPEC-19, later) is meant to reuse them as tool input/output schemas. Pure Zod, no
// runtime imports, so the schemas stay usable on every platform.
//
// Conventions: request bodies are strict (unknown properties are refused), every string is bounded,
// ids are UUIDs, timestamps are RFC 3339 with offset. Responses never carry card images, OCR text,
// internal hashes or job state.
import { z } from "zod";
import { Answers, CaptureSource, Consent, ContactFields, CONTACT_FIELD_KEYS, Questionnaire } from "./index.ts";
import { ApiId, CrmSyncStatus, Cursor, LeadStatus, Timestamp, TimestampIn, nonBlank } from "./primitives.ts";

export * from "./primitives.ts";

// ---------------------------------------------------------------- shared

/** RFC 9457 problem details, with a stable machine code and the request id. */
export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
  instance: z.string().optional(),
  code: z.string(),
  requestId: z.string(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type Problem = z.infer<typeof Problem>;

/** Cursor page: `nextCursor` is opaque; pass it back as `cursor` with the same filters. */
export const page = <T extends z.ZodType>(item: T) =>
  z.object({ data: z.array(item), nextCursor: z.string().nullable() });

export const Limit = z.coerce.number().int().min(1).max(200).default(50);

// ---------------------------------------------------------------- events + questionnaires
export const EventResource = z.object({
  id: ApiId,
  slug: z.string(),
  name: z.string(),
  startsOn: z.iso.date().nullable(),
  endsOn: z.iso.date().nullable(),
  questionnaireId: ApiId,
  questionnaireVersionId: ApiId,
  createdAt: Timestamp,
});
export type EventResource = z.infer<typeof EventResource>;

export const EventCreate = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    name: nonBlank(200),
    startsOn: z.iso.date().optional(),
    endsOn: z.iso.date().optional(),
    questionnaire: Questionnaire,
  })
  .strict();
export type EventCreate = z.infer<typeof EventCreate>;

export const QuestionnaireResource = z.object({
  id: ApiId,
  name: z.string(),
  version: z.number().int(),
  versionId: ApiId,
  definition: Questionnaire,
  eventIds: z.array(ApiId),
  createdAt: Timestamp,
});
export type QuestionnaireResource = z.infer<typeof QuestionnaireResource>;

// ---------------------------------------------------------------- leads
const contactShape = <T extends z.ZodType>(field: T) =>
  Object.fromEntries(CONTACT_FIELD_KEYS.map((k) => [k, field])) as Record<(typeof CONTACT_FIELD_KEYS)[number], T>;

/** Contact fields as the API accepts them (bounded strings). Same keys as the domain ContactFields. */
export const ContactInput = z.object(contactShape(z.string().max(500).optional())).strict();
/** Partial contact update: a string sets, null clears (only with policy `overwrite`). */
export const ContactPatch = z.object(contactShape(z.string().max(500).nullable().optional())).strict();

export const AnswerValueInput = z.union([
  z.string().max(2000),
  z.boolean(),
  z.number(),
  z.array(z.string().max(500)).max(100),
]);
export const AnswersInput = z.record(z.string().min(1).max(100), AnswerValueInput);
export const ConsentInput = Consent.extend({
  capturedAt: TimestampIn,
  noticeVersion: z.string().min(1).max(100),
}).strict();

export const LeadCreate = z
  .object({
    /** client-generated id (optional): a retry with the same id and Idempotency-Key is a replay */
    id: z.uuid().optional(),
    eventId: ApiId,
    source: CaptureSource.default("manual"),
    contact: ContactInput.default({}),
    answers: AnswersInput.default({}),
    // no consent (captured at the booth only) and no capturedBy (the caller is the capturer)
    notes: z.string().max(10_000).optional(),
    /** within the last 90 days */
    capturedAt: TimestampIn.optional(),
    /** set to complete the lead at once (required questions must be answered) */
    completedAt: TimestampIn.optional(),
  })
  .strict();
export type LeadCreate = z.infer<typeof LeadCreate>;

// @relation(REQ-F-063, scope=range_start)
/**
 * Field policies of a lead update (same names as the CRM mapping policies):
 *   fill_empty (default): complement semantics: a value is written only where the lead
 *     has none; non-empty values are kept and reported in `skipped`
 *   overwrite: provided values replace current ones; null clears a field
 */
export const UpdatePolicy = z.enum(["fill_empty", "overwrite"]);
// @relation(REQ-F-063, scope=range_end)
export const LeadPatch = z
  .object({
    policy: UpdatePolicy.default("fill_empty"),
    contact: ContactPatch.optional(),
    answers: z.record(z.string().min(1).max(100), AnswerValueInput.nullable()).optional(),
    notes: z.string().max(10_000).nullable().optional(),
    /** true completes a draft lead (required questions must be answered) */
    complete: z.literal(true).optional(),
  })
  .strict();
export type LeadPatch = z.infer<typeof LeadPatch>;

export const LeadCrmState = z.object({
  status: CrmSyncStatus,
  crmId: z.string().nullable(),
  action: z.enum(["created", "updated"]).nullable(),
  /** CRM error text: only for principals with `sync.read`, else a generic text */
  reason: z.string().nullable(),
  attempts: z.number().int(),
  updatedAt: Timestamp.nullable(),
});
export type LeadCrmState = z.infer<typeof LeadCrmState>;

export const ConsentResource = z.object({
  leadId: ApiId,
  given: z.boolean(),
  marketingEmail: z.boolean().nullable(),
  partnerShare: z.boolean().nullable(),
  capturedAt: Timestamp.nullable(),
  noticeVersion: z.string().nullable(),
  language: z.string().nullable(),
  /** the visitor signature itself is not served by the API */
  hasSignature: z.boolean(),
});
export type ConsentResource = z.infer<typeof ConsentResource>;

export const LeadResource = z.object({
  id: ApiId,
  eventId: ApiId,
  source: CaptureSource,
  status: LeadStatus,
  contact: ContactFields,
  answers: Answers,
  consent: ConsentResource.omit({ leadId: true }).nullable(),
  notes: z.string().nullable(),
  capturedBy: z.string(),
  capturedAt: Timestamp,
  completedAt: Timestamp.nullable(),
  score: z.number().nullable(),
  reviewReasons: z.array(z.string()),
  crm: LeadCrmState,
  /** content version; the ETag of the lead is `"v<version>"` */
  version: z.number().int(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type LeadResource = z.infer<typeof LeadResource>;

export const LeadUpdateResult = LeadResource.extend({ applied: z.array(z.string()), skipped: z.array(z.string()) });

export const LeadSyncResource = z.object({
  leadId: ApiId,
  leadStatus: LeadStatus,
  reviewReasons: z.array(z.string()),
  crm: LeadCrmState,
});
export type LeadSyncResource = z.infer<typeof LeadSyncResource>;

export const LeadListQuery = z
  .object({
    eventId: ApiId.optional(),
    status: LeadStatus.optional(),
    crmStatus: CrmSyncStatus.optional(),
    source: CaptureSource.optional(),
    updatedSince: TimestampIn.optional(),
    capturedFrom: TimestampIn.optional(),
    capturedTo: TimestampIn.optional(),
    /** `-capturedAt` (default, newest first) or `updatedAt` (oldest change first: a change feed) */
    sort: z.enum(["-capturedAt", "updatedAt"]).default("-capturedAt"),
    limit: Limit,
    cursor: Cursor.optional(),
  })
  .strict();

// ---------------------------------------------------------------- exports
export const ExportFormat = z.enum(["csv", "xlsx", "vcf"]);
export const ExportCreate = z.object({ format: ExportFormat, eventId: ApiId.optional() }).strict();
export const ExportStatus = z.enum(["pending", "ready", "failed", "expired"]);
export const ExportResource = z.object({
  id: ApiId,
  format: ExportFormat,
  eventId: ApiId.nullable(),
  status: ExportStatus,
  rowCount: z.number().int().nullable(),
  createdAt: Timestamp,
  readyAt: Timestamp.nullable(),
  expiresAt: Timestamp.nullable(),
  /** relative URL of the file once ready */
  fileUrl: z.string().nullable(),
});
export type ExportResource = z.infer<typeof ExportResource>;

// ---------------------------------------------------------------- OAuth 2.1 client credentials
export const OAuthTokenResponse = z.object({
  access_token: z.string(),
  token_type: z.literal("Bearer"),
  expires_in: z.number().int(),
  scope: z.string(),
});
export const OAuthError = z.object({ error: z.string(), error_description: z.string().optional() });

// ---------------------------------------------------------------- pages (named, one instance each)
import { WebhookDelivery, WebhookSubscription } from "./webhooks.ts";
export const EventPage = page(EventResource);
export const QuestionnairePage = page(QuestionnaireResource);
export const LeadPage = page(LeadResource);
export const ExportPage = page(ExportResource);
export const WebhookPage = page(WebhookSubscription);
export const WebhookDeliveryPage = page(WebhookDelivery);

export * from "./webhooks.ts";
