// @relation(REQ-F-002, scope=file)
// Salesforce OAuth 2.0 web-server flow with PKCE.
import {
  ConnectorError,
  HttpClient,
  tokenAnswer,
  type Fetch,
  type OAuthApp,
  type OAuthFlow,
  type OAuthTokenAnswer,
  type TokenSet,
} from "@leadfair/connector-sdk";
import { SF_LOGIN, SF_SCOPES, assertSalesforceHost } from "./hosts.ts";

export interface SalesforceOAuthOptions {
  /** login.salesforce.com, test.salesforce.com (sandboxes) or the org's My Domain */
  loginUrl?: string;
  fetch?: Fetch;
  scopes?: string[];
}

export function salesforceOAuth(app: OAuthApp, o: SalesforceOAuthOptions = {}): OAuthFlow {
  // the client secret is only ever posted to an allowed Salesforce login host
  const login = assertSalesforceHost(o.loginUrl ?? SF_LOGIN);
  const http = new HttpClient({
    name: "salesforce-oauth",
    base: login,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    classify: (req, status, json) => {
      // OAuth errors: {"error":"invalid_grant","error_description":"expired access/refresh token"}
      const body = json as { error?: string; error_description?: string } | null;
      const msg =
        `salesforce oauth ${req.path} -> ${status}: ${body?.error ?? ""} ${body?.error_description ?? ""}`.trim();
      return new ConnectorError(msg, status >= 500, status, { code: body?.error ?? "OAUTH" });
    },
  });
  const toSet = (j: OAuthTokenAnswer, refreshToken?: string): TokenSet => ({
    accessToken: j.access_token,
    ...(j.refresh_token || refreshToken ? { refreshToken: j.refresh_token ?? refreshToken } : {}),
    // never trust the instance URL of a token response blindly
    ...(j.instance_url ? { instanceUrl: assertSalesforceHost(String(j.instance_url)) } : {}),
    // https://login.salesforce.com/id/<orgId>/<userId>
    ...(typeof j.id === "string" && /\/id\/([^/]+)\//.test(j.id)
      ? { accountId: /\/id\/([^/]+)\//.exec(j.id)![1] }
      : {}),
    ...(j.scope ? { scopes: String(j.scope).split(" ") } : {}),
  });
  return {
    kind: "salesforce",
    authorizeUrl: ({ state, codeChallenge }) => {
      const u = new URL("/services/oauth2/authorize", login);
      u.searchParams.set("response_type", "code");
      u.searchParams.set("client_id", app.clientId);
      u.searchParams.set("redirect_uri", app.redirectUri);
      u.searchParams.set("scope", (o.scopes ?? SF_SCOPES).join(" "));
      u.searchParams.set("state", state);
      u.searchParams.set("code_challenge", codeChallenge);
      u.searchParams.set("code_challenge_method", "S256");
      return u.toString();
    },
    exchange: async (code, codeVerifier) => {
      const r = await http.request({
        method: "POST",
        path: "/services/oauth2/token",
        anonymous: true,
        form: {
          grant_type: "authorization_code",
          code,
          client_id: app.clientId,
          client_secret: app.clientSecret,
          redirect_uri: app.redirectUri,
          code_verifier: codeVerifier,
        },
      });
      return toSet(tokenAnswer(r.json, "salesforce oauth"));
    },
    refresh: async (refreshToken) => {
      const r = await http.request({
        method: "POST",
        path: "/services/oauth2/token",
        anonymous: true,
        form: {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          client_id: app.clientId,
          client_secret: app.clientSecret,
        },
      });
      return toSet(tokenAnswer(r.json, "salesforce oauth"), refreshToken);
    },
    revoke: async (token) => {
      await http
        .request({ method: "POST", path: "/services/oauth2/revoke", anonymous: true, form: { token } })
        .catch(() => {});
    },
  };
}
