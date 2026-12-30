// HubSpot constants: API hosts, OAuth scopes, association ids, default mapping templates and rate limits.
import type { MappingDocInput } from "@leadfair/domain";
import type { RateLimitPolicy } from "@leadfair/connector-sdk";

export const HUBSPOT_API = "https://api.hubapi.com";
export const HUBSPOT_APP = "https://app.hubspot.com";
export const EXTERNAL_ID_PROPERTY = "leadfair_id";
// the owner lookup of routing needs crm.objects.owners.read
export const HUBSPOT_SCOPES = [
  "oauth",
  "crm.objects.contacts.read",
  "crm.objects.contacts.write",
  "crm.objects.companies.read",
  "crm.objects.companies.write",
  "crm.schemas.contacts.read",
  "crm.schemas.companies.read",
  "crm.objects.owners.read",
];
/** optional: lets ensureSchema create the external-id property */
export const HUBSPOT_OPTIONAL_SCOPES = [
  "crm.schemas.contacts.write",
  "crm.schemas.companies.write",
  "crm.objects.deals.read",
  "crm.objects.deals.write",
];

// HubSpot-defined association type ids (v4)
export const ASSOC = {
  contactToCompany: 279,
  noteToContact: 202,
  noteToCompany: 190,
  dealToContact: 3,
  dealToCompany: 341,
} as const;

// @relation(US-114-AC2, scope=range_start)
/**
 * Conversation properties on the contact. ensureConversationProperties creates
 * them when the schema-write scope is granted; the app adds HUBSPOT_CONVERSATION_FIELDS to the default
 * mapping when the described schema has them (the activity always carries every conversation's values).
 */
export const CONVERSATION_PROPERTIES = [
  // the CRM values of both presets (Hot / Warm / Cold is the default scale); custom values: an admin adds options
  {
    name: "leadfair_rating",
    label: "leadfair rating",
    type: "enumeration",
    fieldType: "select",
    options: ["Hot", "Warm", "Cold", "A", "B", "C"],
  },
  {
    name: "leadfair_contact_type",
    label: "leadfair contact type",
    type: "enumeration",
    fieldType: "select",
    options: ["customer", "prospect", "competitor", "applicant", "press", "other"],
  },
  { name: "leadfair_intention", label: "leadfair intention", type: "string", fieldType: "text" },
] as const;
// @relation(US-114-AC2, scope=range_end)
export const HUBSPOT_CONVERSATION_FIELDS: NonNullable<MappingDocInput["objects"][number]["fields"]> = [
  { target: "leadfair_rating", source: "lead.rating" },
  { target: "leadfair_contact_type", source: "lead.contactType" },
  { target: "leadfair_intention", source: "lead.intention", transforms: [{ op: "truncate", max: 500 }] },
];

// @relation(REQ-F-003, scope=range_start)
/** Default mapping: Contact + Company. */
export const HUBSPOT_TEMPLATE: MappingDocInput = {
  schemaVersion: 1,
  crm: "hubspot",
  mode: "contact_company",
  objects: [
    {
      role: "organization",
      object: "companies",
      externalIdField: EXTERNAL_ID_PROPERTY,
      fields: [
        { target: "name", source: "contact.company", required: true, transforms: [{ op: "trim" }] },
        { target: "domain", source: "derived.domain" },
        { target: "website", source: "contact.website" },
        { target: "city", source: "contact.city" },
        { target: "country", source: "contact.country" },
      ],
    },
    {
      role: "person",
      object: "contacts",
      externalIdField: EXTERNAL_ID_PROPERTY,
      fields: [
        { target: "firstname", source: "contact.firstName" },
        { target: "lastname", source: "contact.lastName" },
        { target: "email", source: "contact.email", transforms: [{ op: "trim" }, { op: "lower" }] },
        { target: "company", source: "contact.company" },
        { target: "jobtitle", source: "contact.jobTitle" },
        { target: "phone", source: "contact.phone", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "mobilephone", source: "contact.mobile", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "website", source: "contact.website" },
        { target: "address", source: "contact.street" },
        { target: "city", source: "contact.city" },
        { target: "zip", source: "contact.zip" },
        { target: "country", source: "contact.country" },
        { target: "lifecyclestage", source: "const", value: "lead", policy: "never" },
        // the routed owner; complement only, so an existing contact keeps its owner
        { target: "hubspot_owner_id", source: "lead.ownerCrmId" },
      ],
    },
  ],
  activity: { enabled: true, object: "notes", subject: "Trade show lead: {event.name}" },
  // one deal per person and intention; off until the admin switches it on
  deal: {
    enabled: false,
    object: "deals",
    name: "{lead.intention}: {derived.fullName}",
    fields: [{ target: "hubspot_owner_id", source: "lead.ownerCrmId" }],
  },
};
// @relation(REQ-F-003, scope=range_end)
export const HUBSPOT_TEMPLATES: Record<string, MappingDocInput> = { contact_company: HUBSPOT_TEMPLATE };

/** HubSpot limits (2025): OAuth apps 110 / 10 s per account; private apps 100 (Free/Starter) to 190 / 10 s; search 5 / s. */
// capacity + refill x window must not exceed the limit in ANY window, and the sustained
// rate is the refill: 10 + 9/s x 10 s = 100 per 10 s (9/s sustained); search 1 + 4/s = 5 per s (4/s)
export const HUBSPOT_LIMITS: RateLimitPolicy = {
  buckets: { default: { capacity: 10, refillPerSec: 9 }, search: { capacity: 1, refillPerSec: 4 } },
  daily: 250_000,
  maxInlineWaitMs: 5_000,
  notes:
    "100 per 10 s (lowest tier), search 5/s (search responses carry no limit headers); daily quota from X-HubSpot-RateLimit-Daily-Remaining",
};
