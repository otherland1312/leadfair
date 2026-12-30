// @relation(REQ-F-081, scope=file)
// Outbound webhook contract (SPEC-18): event envelope, event data, subscriptions and the
// delivery log. Deliveries follow the Standard Webhooks spec: headers `webhook-id` (= event id, the
// same on every retry and redelivery: use it to deduplicate), `webhook-timestamp` (unix seconds) and
// `webhook-signature` (`v1,<base64 HMAC-SHA256>` over `<id>.<timestamp>.<body>`; during a secret
// rotation one signature per active secret, space separated). Payloads are thin: ids, states and a
// resource URL, never contact data (fetch the resource with the API).
import { z } from "zod";
import { CaptureSource } from "./index.ts";
import { ApiId, CrmSyncStatus, Cursor, LeadStatus, Timestamp } from "./primitives.ts";

export const WEBHOOK_EVENT_TYPES = [
  "lead.created",
  "lead.completed",
  "lead.synced",
  "lead.sync_failed",
  "lead.review_required",
  "export.ready",
] as const;
export const WebhookEventType = z.enum(WEBHOOK_EVENT_TYPES);
export type WebhookEventType = z.infer<typeof WebhookEventType>;

export const LeadEventData = z.object({
  leadId: ApiId,
  eventId: ApiId,
  source: CaptureSource,
  status: LeadStatus,
  crmStatus: CrmSyncStatus.nullable(),
  /** lead content version at the time of the event (orders events of one lead) */
  version: z.number().int(),
  /** lead.review_required: `extraction_hold` (before the CRM) or `duplicate_review` (during the push) */
  reason: z.enum(["extraction_hold", "duplicate_review"]).optional(),
  /** lead.sync_failed: number of attempts made */
  attempts: z.number().int().optional(),
  /** relative API URL of the lead */
  url: z.string(),
});
export type LeadEventData = z.infer<typeof LeadEventData>;

export const ExportEventData = z.object({
  exportId: ApiId,
  format: z.enum(["csv", "xlsx", "vcf"]),
  eventId: ApiId.nullable(),
  rowCount: z.number().int(),
  /** relative API URL of the export file */
  url: z.string(),
});
export type ExportEventData = z.infer<typeof ExportEventData>;

const envelope = <T extends z.ZodType, K extends WebhookEventType>(type: K, data: T) =>
  z.object({ id: ApiId, type: z.literal(type), timestamp: Timestamp, tenantId: ApiId, data });

/** One schema per event type (OpenAPI `webhooks` section). */
export const WEBHOOK_EVENT_SCHEMAS = {
  "lead.created": envelope("lead.created", LeadEventData),
  "lead.completed": envelope("lead.completed", LeadEventData),
  "lead.synced": envelope("lead.synced", LeadEventData),
  "lead.sync_failed": envelope("lead.sync_failed", LeadEventData),
  "lead.review_required": envelope("lead.review_required", LeadEventData),
  "export.ready": envelope("export.ready", ExportEventData),
} as const satisfies Record<WebhookEventType, z.ZodType>;

export const WebhookEvent = z.discriminatedUnion(
  "type",
  Object.values(WEBHOOK_EVENT_SCHEMAS) as unknown as [z.ZodObject, ...z.ZodObject[]],
);
export type WebhookEvent = {
  id: string;
  type: WebhookEventType;
  timestamp: string;
  tenantId: string;
  data: LeadEventData | ExportEventData;
};

// ---------------------------------------------------------------- subscriptions
export const WebhookOrdering = z.enum(["none", "per_subscription"]);
/** unverified: created or URL changed, the endpoint has not answered the verification challenge yet */
export const WebhookStatus = z.enum(["unverified", "active", "disabled"]);
export const WebhookSettableStatus = z.enum(["active", "disabled"]);

const eventTypes = z
  .array(WebhookEventType)
  .min(1)
  .max(WEBHOOK_EVENT_TYPES.length)
  .refine((a) => new Set(a).size === a.length, "event types must be unique")
  .meta({ uniqueItems: true });

export const WebhookCreate = z
  .object({
    url: z.url().max(2000),
    eventTypes,
    /** limit to these events (null/absent = all events the caller can see) */
    eventIds: z.array(ApiId).min(1).max(100).nullable().optional(),
    description: z.string().max(500).optional(),
    /**
     * none (default): deliveries run in parallel, at least once, consumers order by `timestamp` and
     * `data.version`. per_subscription: one delivery at a time in event order; a failing delivery
     * holds the ones behind it until it succeeds or is dead-lettered.
     */
    ordering: WebhookOrdering.default("none"),
  })
  .strict();
export type WebhookCreate = z.infer<typeof WebhookCreate>;

export const WebhookUpdate = z
  .object({
    url: z.url().max(2000).optional(),
    eventTypes: eventTypes.optional(),
    eventIds: z.array(ApiId).min(1).max(100).nullable().optional(),
    description: z.string().max(500).nullable().optional(),
    ordering: WebhookOrdering.optional(),
    /** re-enable an endpoint that was disabled (by hand or after repeated dead letters); runs the verification again when needed */
    status: WebhookSettableStatus.optional(),
  })
  .strict();
export type WebhookUpdate = z.infer<typeof WebhookUpdate>;

export const WebhookSubscription = z.object({
  id: ApiId,
  /** the creator sees the full URL; everyone else without query string (URL tokens) */
  url: z.string(),
  eventTypes: z.array(WebhookEventType),
  eventIds: z.array(ApiId).nullable(),
  description: z.string().nullable(),
  ordering: WebhookOrdering,
  status: WebhookStatus,
  disabledReason: z.string().nullable(),
  /** why the endpoint is unverified (the last verification attempt), else null */
  verificationError: z.string().nullable(),
  verifiedAt: Timestamp.nullable(),
  /** principal that created it ("apikey:<id>" or "user:<id>"); API keys manage only their own */
  createdBy: z.string(),
  /** while rotated-out secrets still sign (overlap window), the latest end */
  previousSecretExpiresAt: Timestamp.nullable(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  version: z.number().int(),
});
export type WebhookSubscription = z.infer<typeof WebhookSubscription>;

/** Returned once on create and on rotation: the signing secret (`whsec_<base64>`). */
export const WebhookSecret = z.object({
  webhookId: ApiId,
  secret: z.string(),
  previousSecretExpiresAt: Timestamp.nullable(),
});
export const WebhookCreated = WebhookSubscription.extend({ secret: z.string() });
export const WebhookRotate = z
  .object({
    overlapSeconds: z
      .number()
      .int()
      .min(0)
      .max(7 * 86_400)
      .default(86_400),
  })
  .strict();

// ---------------------------------------------------------------- delivery log
export const DeliveryStatus = z.enum(["pending", "delivering", "retrying", "succeeded", "dead"]);
export const WebhookDelivery = z.object({
  id: ApiId,
  webhookId: ApiId,
  eventId: ApiId,
  eventType: WebhookEventType,
  status: DeliveryStatus,
  attempts: z.number().int(),
  nextAttemptAt: Timestamp.nullable(),
  lastAttemptAt: Timestamp.nullable(),
  lastStatusCode: z.number().int().nullable(),
  lastError: z.string().nullable(),
  deliveredAt: Timestamp.nullable(),
  createdAt: Timestamp,
  /** a manual redelivery points at the delivery it repeats */
  redeliveryOf: ApiId.nullable(),
});
export type WebhookDelivery = z.infer<typeof WebhookDelivery>;

export const WebhookAttempt = z.object({
  attempt: z.number().int(),
  at: Timestamp,
  statusCode: z.number().int().nullable(),
  error: z.string().nullable(),
  latencyMs: z.number().int(),
});
export const WebhookDeliveryDetail = WebhookDelivery.extend({
  attemptLog: z.array(WebhookAttempt),
  payload: WebhookEvent,
});
export const DeliveryListQuery = z
  .object({
    status: DeliveryStatus.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: Cursor.optional(),
  })
  .strict();
