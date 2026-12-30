// Salesforce default mapping templates (Lead, Contact + Account) and rate limits.
import type { MappingDocInput } from "@leadfair/domain";
import type { RateLimitPolicy } from "@leadfair/connector-sdk";
import { SF_EXTERNAL_ID } from "./hosts.ts";

export const LEADSOURCE = { target: "LeadSource", source: "const", value: "Trade Show", policy: "never" } as const;
// @relation(US-114-AC2, scope=range_start)
/** The routed owner; complement only, so an existing record keeps its owner */
export const OWNER = { target: "OwnerId", source: "lead.ownerCrmId" } as const;
// @relation(US-114-AC2, scope=range_end)
/**
 * Conversation fields as custom fields: an admin creates them; the app adds them to the default
 * mapping when the described schema has them (the Task always carries every conversation's values).
 * Lead mode uses the standard Lead.Rating: the default scale's CRM values Hot / Warm / Cold pass as they are, the
 * A / B / C preset maps onto them ("A / B / C -> A / B / C" unless the mapping says otherwise).
 */
export const SALESFORCE_CONVERSATION_FIELDS: Record<
  "lead" | "contact_account",
  NonNullable<MappingDocInput["objects"][number]["fields"]>
> = {
  lead: [
    { target: "Leadfair_Contact_Type__c", source: "lead.contactType" },
    { target: "Leadfair_Intention__c", source: "lead.intention", transforms: [{ op: "truncate", max: 255 }] },
  ],
  contact_account: [
    { target: "Leadfair_Rating__c", source: "lead.rating" },
    { target: "Leadfair_Contact_Type__c", source: "lead.contactType" },
    { target: "Leadfair_Intention__c", source: "lead.intention", transforms: [{ op: "truncate", max: 255 }] },
  ],
};

// @relation(REQ-F-003, scope=range_start)
/** Default mapping, Lead mode (the usual target for trade-show leads). */
export const SALESFORCE_LEAD_TEMPLATE: MappingDocInput = {
  schemaVersion: 1,
  crm: "salesforce",
  mode: "lead",
  objects: [
    {
      role: "person",
      object: "Lead",
      externalIdField: SF_EXTERNAL_ID,
      // a person who is already a Contact is linked (Task on the Contact), not created again as a Lead
      alsoMatch: [
        {
          object: "Contact",
          matchFields: {
            email: "Email",
            firstName: "FirstName",
            lastName: "LastName",
            phone: "Phone",
            mobile: "MobilePhone",
          },
        },
      ],
      fields: [
        { target: "FirstName", source: "contact.firstName", transforms: [{ op: "truncate", max: 40 }] },
        { target: "LastName", source: "contact.lastName", required: true, transforms: [{ op: "truncate", max: 80 }] },
        { target: "Email", source: "contact.email", transforms: [{ op: "trim" }, { op: "lower" }] },
        {
          target: "Company",
          source: "contact.company",
          required: true,
          transforms: [
            { op: "default", value: "[not provided]" },
            { op: "truncate", max: 255 },
          ],
        },
        { target: "Title", source: "contact.jobTitle", transforms: [{ op: "truncate", max: 128 }] },
        { target: "Phone", source: "contact.phone", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "MobilePhone", source: "contact.mobile", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "Website", source: "contact.website" },
        { target: "Street", source: "contact.street" },
        { target: "City", source: "contact.city" },
        { target: "PostalCode", source: "contact.zip" },
        { target: "Country", source: "contact.country" },
        LEADSOURCE,
        {
          target: "Rating",
          source: "lead.rating",
          transforms: [
            { op: "map", values: { Hot: "Hot", Warm: "Warm", Cold: "Cold", A: "Hot", B: "Warm", C: "Cold" } },
          ],
        },
        OWNER,
      ],
    },
  ],
  activity: { enabled: true, object: "Task", subject: "Trade show lead: {event.name}" },
};
// @relation(REQ-F-003, scope=range_end)

// @relation(REQ-F-003, scope=range_start)
/** Default mapping, Contact + Account mode. */
export const SALESFORCE_CONTACT_TEMPLATE: MappingDocInput = {
  schemaVersion: 1,
  crm: "salesforce",
  mode: "contact_account",
  objects: [
    {
      role: "organization",
      object: "Account",
      externalIdField: SF_EXTERNAL_ID,
      fields: [
        { target: "Name", source: "contact.company", required: true, transforms: [{ op: "truncate", max: 255 }] },
        { target: "Website", source: "contact.website" },
        { target: "BillingStreet", source: "contact.street" },
        { target: "BillingCity", source: "contact.city" },
        { target: "BillingPostalCode", source: "contact.zip" },
        { target: "BillingCountry", source: "contact.country" },
      ],
    },
    {
      role: "person",
      object: "Contact",
      externalIdField: SF_EXTERNAL_ID,
      fields: [
        { target: "FirstName", source: "contact.firstName", transforms: [{ op: "truncate", max: 40 }] },
        { target: "LastName", source: "contact.lastName", required: true, transforms: [{ op: "truncate", max: 80 }] },
        { target: "Email", source: "contact.email", transforms: [{ op: "trim" }, { op: "lower" }] },
        { target: "Title", source: "contact.jobTitle", transforms: [{ op: "truncate", max: 128 }] },
        { target: "Phone", source: "contact.phone", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "MobilePhone", source: "contact.mobile", transforms: [{ op: "e164", defaultCountry: "DE" }] },
        { target: "MailingStreet", source: "contact.street" },
        { target: "MailingCity", source: "contact.city" },
        { target: "MailingPostalCode", source: "contact.zip" },
        { target: "MailingCountry", source: "contact.country" },
        LEADSOURCE,
        OWNER,
      ],
    },
  ],
  activity: { enabled: true, object: "Task", subject: "Trade show lead: {event.name}" },
  // one Opportunity per person and intention; off until the admin switches it on
  deal: {
    enabled: false,
    object: "Opportunity",
    name: "{lead.intention}: {derived.fullName}",
    fields: [
      { target: "StageName", source: "const", value: "Prospecting" },
      { target: "OwnerId", source: "lead.ownerCrmId" },
    ],
  },
};
// @relation(REQ-F-003, scope=range_end)
export const SALESFORCE_TEMPLATES: Record<string, MappingDocInput> = {
  lead: SALESFORCE_LEAD_TEMPLATE,
  contact_account: SALESFORCE_CONTACT_TEMPLATE,
};

/**
 * Salesforce has no short-window limit: a rolling 24 h request allocation (edition + licences) and 25
 * concurrent requests longer than 20 s. The bucket is only a safety valve against runaway loops; the
 * daily quota is enforced from Sforce-Limit-Info.
 */
export const SALESFORCE_LIMITS: RateLimitPolicy = {
  // @relation(REQ-NF-012, scope=range_start)
  // above the burst (100 scans/s x 3 calls): never the bottleneck, only a brake on loops
  buckets: { default: { capacity: 600, refillPerSec: 300 } },
  // @relation(REQ-NF-012, scope=range_end)
  daily: 100_000,
  maxInlineWaitMs: 5_000,
  notes: "daily allocation read from Sforce-Limit-Info; pause at 98 % use",
};
