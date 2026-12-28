import type { ConnectorDefinition } from "@leadfair/connector-sdk";
import { HUBSPOT_CONVERSATION_FIELDS, HUBSPOT_TEMPLATES, HUBSPOT_LIMITS } from "./templates.ts";
import { HubSpotConnector } from "./connector.ts";
import { hubspotOAuth } from "./oauth.ts";

/** The HubSpot entry for the connector registry (`registerConnector(hubspot)`). */
export const hubspot: ConnectorDefinition = {
  kind: "hubspot",
  displayName: "HubSpot",
  templates: HUBSPOT_TEMPLATES,
  defaultMode: "contact_company",
  limits: HUBSPOT_LIMITS,
  privateAppTokens: true,
  conversationFields: () => HUBSPOT_CONVERSATION_FIELDS,
  create: (ctx) =>
    new HubSpotConnector({
      tokens: ctx.tokens,
      portalId: ctx.accountId ?? null,
      ...(ctx.settings?.apiBase ? { base: ctx.settings.apiBase } : {}),
      ...(ctx.settings?.appBase ? { appBase: ctx.settings.appBase } : {}),
      ...(ctx.settings?.searchLagMs !== undefined ? { searchLagMs: ctx.settings.searchLagMs } : {}),
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
      ...(ctx.limiter ? { limiter: ctx.limiter } : {}),
      ...(ctx.clock ? { clock: ctx.clock } : {}),
    }),
  oauth: (app, ctx) =>
    hubspotOAuth(app, {
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
      ...(ctx.clock ? { clock: ctx.clock } : {}),
      ...(ctx.settings?.apiBase ? { apiBase: ctx.settings.apiBase } : {}),
      ...(ctx.settings?.appBase ? { appBase: ctx.settings.appBase } : {}),
    }),
  // the external-id property and the conversation properties; both need the schema-write scope
  prepare: async (c) => {
    if (!(c instanceof HubSpotConnector)) return null;
    const externalId = await c.ensureSchema().catch(() => null);
    await c.ensureConversationProperties().catch(() => null);
    return externalId;
  },
};
