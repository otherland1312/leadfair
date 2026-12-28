import type { ConnectorDefinition } from "@leadfair/connector-sdk";
import { SF_LOGIN, assertSalesforceHost } from "./hosts.ts";
import { SALESFORCE_CONVERSATION_FIELDS, SALESFORCE_TEMPLATES, SALESFORCE_LIMITS } from "./templates.ts";
import { SalesforceConnector } from "./connector.ts";
import { salesforceOAuth } from "./oauth.ts";

/** The Salesforce entry for the connector registry (`registerConnector(salesforce)`). */
export const salesforce: ConnectorDefinition = {
  kind: "salesforce",
  displayName: "Salesforce",
  templates: SALESFORCE_TEMPLATES,
  defaultMode: "lead",
  limits: SALESFORCE_LIMITS,
  conversationFields: (mode) =>
    SALESFORCE_CONVERSATION_FIELDS[mode as keyof typeof SALESFORCE_CONVERSATION_FIELDS] ?? [],
  create: (ctx) =>
    new SalesforceConnector({
      tokens: ctx.tokens,
      instanceUrl: ctx.instanceUrl ?? (async () => ""),
      ...(ctx.settings?.apiVersion ? { apiVersion: ctx.settings.apiVersion } : {}),
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
      ...(ctx.limiter ? { limiter: ctx.limiter } : {}),
      ...(ctx.clock ? { clock: ctx.clock } : {}),
    }),
  oauth: (app, ctx) =>
    salesforceOAuth(app, {
      loginUrl: ctx.loginUrl ?? ctx.settings?.loginUrl ?? SF_LOGIN,
      ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    }),
  loginUrl: {
    default: SF_LOGIN,
    allowed: "https://login.salesforce.com, https://test.salesforce.com or a My Domain (*.my.salesforce.com)",
    check: assertSalesforceHost,
  },
  recordUrl: (ref, instanceUrl) =>
    instanceUrl && /^[A-Za-z0-9]{15,18}$/.test(ref.id) && /^[A-Za-z0-9_]+$/.test(ref.object)
      ? `${instanceUrl.replace(/\/$/, "")}/lightning/r/${ref.object}/${ref.id}/view`
      : null,
};
