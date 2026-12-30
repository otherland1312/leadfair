// @relation(REQ-F-003, REQ-F-004, scope=file)
// CRM mapping documents (SPEC-12): the API contract of the mapping UI and the
// input of the connector-sdk mapping engine. A mapping is a versioned, per-integration document:
// canonical lead -> one person object (+ optionally one organization object) + one activity.
// ADR-012 names JSONata; this package uses a typed transform pipeline instead.
import { z } from "zod";

export const CrmKind = z.enum(["hubspot", "salesforce", "fake"]);
export type CrmKind = z.infer<typeof CrmKind>;

/** lead: one Lead object (Salesforce). contact_account / contact_company: person + organization. */
export const MappingMode = z.enum(["lead", "contact_account", "contact_company"]);
export type MappingMode = z.infer<typeof MappingMode>;

const CONTACT_PATHS = [
  "firstName",
  "lastName",
  "email",
  "company",
  "jobTitle",
  "phone",
  "mobile",
  "website",
  "street",
  "city",
  "zip",
  "country",
] as const;
/**
 * Where a mapped value comes from.
 * contact.*   card / form fields      answers.<questionId>  questionnaire answer
 * lead.*      report metadata (rating, contactType, intention, owner = owner e-mail, ownerCrmId = the
 *             owner's CRM user id)    event.*               event metadata
 * consent.*   consent record          derived.*             computed (domain, full name, answer summary)
 * const       the FieldMap's `value`
 */
export const SOURCE_PATH = new RegExp(
  `^(contact\\.(${CONTACT_PATHS.join("|")})|answers\\.[A-Za-z0-9_-]{1,64}|lead\\.(id|source|score|capturedAt|capturedBy|completedAt|notes|rating|contactType|intention|owner|ownerCrmId)|event\\.(id|name|startsOn)|consent\\.(marketingEmail|capturedAt|noticeVersion)|derived\\.(domain|fullName|answerSummary)|const)$`,
);
export const SourcePath = z.string().regex(SOURCE_PATH, "unknown source path");

export const Transform = z.discriminatedUnion("op", [
  z.object({ op: z.literal("trim") }),
  z.object({ op: z.literal("lower") }),
  z.object({ op: z.literal("upper") }),
  z.object({ op: z.literal("truncate"), max: z.number().int().min(1).max(131_072) }),
  /** phone number -> E.164; numbers without a country code get defaultCountry's prefix */
  z.object({
    op: z.literal("e164"),
    defaultCountry: z
      .string()
      .regex(/^[A-Z]{2}$/)
      .default("DE"),
  }),
  /** picklist value map; unmapped values -> fallback, or dropped when no fallback */
  z.object({ op: z.literal("map"), values: z.record(z.string(), z.string()), fallback: z.string().optional() }),
  /** arrays (multi-select answers) -> one string */
  z.object({ op: z.literal("join"), sep: z.string().max(5).default(";") }),
  /** booleans -> two strings (e.g. "Yes"/"No" picklists) */
  z.object({ op: z.literal("bool"), true: z.string(), false: z.string() }),
  /** ISO timestamp -> date (YYYY-MM-DD) or epoch milliseconds (HubSpot date properties) */
  z.object({ op: z.literal("date"), format: z.enum(["date", "iso", "epoch_ms"]) }),
  z.object({ op: z.literal("default"), value: z.string() }),
  /** URL or e-mail -> registrable host (www. stripped) */
  z.object({ op: z.literal("domain") }),
  z.object({ op: z.literal("prefix"), value: z.string().max(100) }),
]);
export type Transform = z.infer<typeof Transform>;

// @relation(REQ-F-063, scope=range_start)
/** fill_empty (default) = complement only. overwrite: our value wins. never: create only. */
export const FieldPolicy = z.enum(["fill_empty", "overwrite", "never"]);
// @relation(REQ-F-063, scope=range_end)
export type FieldPolicy = z.infer<typeof FieldPolicy>;

export const FieldMap = z.object({
  target: z.string().min(1).max(255),
  source: SourcePath,
  value: z.string().max(1000).optional(),
  transforms: z.array(Transform).max(10).default([]),
  policy: FieldPolicy.default("fill_empty"),
  /** our own required flag (in addition to what the CRM reports as required) */
  required: z.boolean().default(false),
});
export type FieldMap = z.infer<typeof FieldMap>;

/** Canonical keys the entity resolver compares. Remote field names per object. */
export const MatchFieldMap = z
  .object({
    email: z.string(),
    firstName: z.string(),
    lastName: z.string(),
    company: z.string(),
    phone: z.string(),
    mobile: z.string(),
    name: z.string(),
    domain: z.string(),
    website: z.string(),
    city: z.string(),
  })
  .partial();
export type MatchFieldMap = z.infer<typeof MatchFieldMap>;

/** CRM object names go into URL paths: letters, digits, _ and - only */
export const CrmObjectName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/, "invalid CRM object name");

export const ObjectMapping = z.object({
  role: z.enum(["person", "organization"]),
  object: CrmObjectName,
  fields: z.array(FieldMap).max(200),
  // @relation(REQ-F-062, scope=range_start)
  /** Remote field that holds our external id, when the CRM has one. */
  externalIdField: z.string().max(100).optional(),
  // @relation(REQ-F-062, scope=range_end)
  /** Other objects searched for duplicates and linked but never written (e.g. Contact in Lead mode). */
  alsoMatch: z
    .array(z.object({ object: CrmObjectName, matchFields: MatchFieldMap }))
    .max(3)
    .default([]),
});
export type ObjectMapping = z.infer<typeof ObjectMapping>;

export const ActivityMapping = z.object({
  enabled: z.boolean().default(true),
  /** Salesforce: Task. HubSpot: notes. */
  object: CrmObjectName,
  /** remote field with a unique key for the activity (e.g. Task.Leadfair_Id__c), when the CRM has one */
  externalIdField: z
    .string()
    .regex(/^[A-Za-z][A-Za-z0-9_]{0,79}$/)
    .optional(),
  /** {event.name}, {lead.capturedAt} ... placeholders */
  subject: z.string().max(200).default("Trade show lead: {event.name}"),
});
export type ActivityMapping = z.infer<typeof ActivityMapping>;

/**
 * An optional deal per intention. One deal per person and intention (a second conversation
 * with the same intention links to it). `intentions` limits which answers open a deal (absent = every
 * intention); conversations without an intention never open one.
 */
export const DealMapping = z.object({
  enabled: z.boolean().default(false),
  /** HubSpot: deals. Salesforce: Opportunity. */
  object: CrmObjectName,
  /** {event.name}, {lead.intention} ... placeholders */
  name: z.string().max(200).default("{lead.intention}: {derived.fullName}"),
  intentions: z.array(z.string().min(1).max(500)).max(50).optional(),
  fields: z.array(FieldMap).max(50).default([]),
});
export type DealMapping = z.infer<typeof DealMapping>;

export const MappingDoc = z
  .object({
    schemaVersion: z.literal(1),
    crm: CrmKind,
    mode: MappingMode,
    objects: z.array(ObjectMapping).min(1).max(2),
    activity: ActivityMapping,
    deal: DealMapping.optional(),
  })
  .superRefine((m, ctx) => {
    const roles = m.objects.map((o) => o.role);
    if (roles.filter((r) => r === "person").length !== 1)
      ctx.addIssue({ code: "custom", message: "exactly one person object", path: ["objects"] });
    if (m.mode === "lead" && roles.includes("organization"))
      ctx.addIssue({ code: "custom", message: "lead mode has no organization object", path: ["objects"] });
    if (m.mode !== "lead" && !roles.includes("organization"))
      ctx.addIssue({ code: "custom", message: `${m.mode} needs an organization object`, path: ["objects"] });
  });
export type MappingDoc = z.infer<typeof MappingDoc>;
/** Input type (defaults not yet applied), e.g. for templates written as literals. */
export type MappingDocInput = z.input<typeof MappingDoc>;

/** Entity resolution bands (ADR-011). Placeholders until tuned on labelled data. */
export const ErThresholds = z
  .object({ auto: z.number().min(0.5).max(1).default(0.92), review: z.number().min(0.3).max(1).default(0.7) })
  .refine((t) => t.review < t.auto, "review threshold must be below auto");
export type ErThresholds = z.infer<typeof ErThresholds>;
