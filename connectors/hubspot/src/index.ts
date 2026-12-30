// @relation(REQ-F-002, REQ-F-062, scope=file)
// HubSpot connector, CRM v3/v4 API. Auth: OAuth app (authorization code + refresh)
// or a private-app token. Objects: contacts + companies (association), notes as the activity.
// OAuth scopes: see HUBSPOT_SCOPES. Private apps need the same scopes.
// Idempotency: a unique custom property `leadfair_id` (created by ensureSchema when
// the schema-write scope is granted) plus HubSpot's unique e-mail. Consistent reads by idProperty
// are used before the (eventually consistent) search index.
// Files: templates (default mappings, scopes, limits), format (request and response helpers),
// connector (CrmConnector), oauth, definition (registry entry).
export {
  HUBSPOT_API,
  HUBSPOT_APP,
  EXTERNAL_ID_PROPERTY,
  HUBSPOT_SCOPES,
  HUBSPOT_OPTIONAL_SCOPES,
  CONVERSATION_PROPERTIES,
  HUBSPOT_CONVERSATION_FIELDS,
  HUBSPOT_TEMPLATE,
  HUBSPOT_TEMPLATES,
  HUBSPOT_LIMITS,
} from "./templates.ts";
export { obj, noteHtml, entryHtml, hubspotFieldType } from "./format.ts";
export { HUBSPOT_SEARCH_LAG_MS, HubSpotConnector, type HubSpotOptions } from "./connector.ts";
export { hubspotOAuth, type HubSpotOAuthOptions } from "./oauth.ts";
export { hubspot } from "./definition.ts";
