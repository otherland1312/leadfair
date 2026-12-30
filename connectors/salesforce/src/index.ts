// @relation(REQ-F-002, REQ-F-003, REQ-F-061, REQ-F-062, scope=file)
// Salesforce connector, REST API. OAuth 2.0 web-server flow with PKCE, refresh on 401.
// Modes (templates): Lead, or Contact + Account. Composite API for the create chain
// (Account -> Contact -> Task in one round trip, all or nothing), sObject Collections for batches.
// Duplicates: our scored matching first; Salesforce duplicate-rule responses
// (DUPLICATES_DETECTED) are scored too and end as a link or a review item, never a blind bypass.
// Idempotency: upsert by an external-id field (`Leadfair_Id__c`) when the org has it,
// otherwise the step journal re-finds records by match keys and the Task by its marker.
// Files: hosts (login and instance host allowlist), templates (default mappings, limits), format
// (SOQL, field types, errors), connector (CrmConnector), oauth, definition (registry entry).
export {
  SF_LOGIN,
  SF_SANDBOX_LOGIN,
  SF_API_VERSION,
  SF_EXTERNAL_ID,
  SF_SCOPES,
  assertSalesforceHost,
} from "./hosts.ts";
export {
  SALESFORCE_CONVERSATION_FIELDS,
  SALESFORCE_LEAD_TEMPLATE,
  SALESFORCE_CONTACT_TEMPLATE,
  SALESFORCE_TEMPLATES,
  SALESFORCE_LIMITS,
} from "./templates.ts";
export { sfFieldType, soqlString, websiteVariants, sfError } from "./format.ts";
export { SalesforceConnector, type SalesforceOptions } from "./connector.ts";
export { salesforceOAuth, type SalesforceOAuthOptions } from "./oauth.ts";
export { salesforce } from "./definition.ts";
