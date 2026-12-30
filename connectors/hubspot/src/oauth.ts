// @relation(REQ-F-002, scope=file)
// HubSpot OAuth 2.0 authorization-code flow.
import {
  HttpClient,
  realClock,
  tokenAnswer,
  type Clock,
  type Fetch,
  type OAuthApp,
  type OAuthFlow,
  type OAuthTokenAnswer,
  type TokenSet,
} from "@leadfair/connector-sdk";
import { HUBSPOT_API, HUBSPOT_APP, HUBSPOT_SCOPES, HUBSPOT_OPTIONAL_SCOPES } from "./templates.ts";
import { classify } from "./format.ts";

export interface HubSpotOAuthOptions {
  fetch?: Fetch;
  apiBase?: string;
  appBase?: string;
  scopes?: string[];
  optionalScopes?: string[];
  /** time source for the token expiry (tests) */
  clock?: Clock;
}

/** HubSpot OAuth 2.0 authorization-code flow. HubSpot does not support PKCE: codeChallenge is ignored. */
export function hubspotOAuth(app: OAuthApp, o: HubSpotOAuthOptions = {}): OAuthFlow {
  const http = new HttpClient({
    name: "hubspot-oauth",
    base: o.apiBase ?? HUBSPOT_API,
    ...(o.fetch ? { fetch: o.fetch } : {}),
    classify,
  });
  // the portal id comes from an authenticated call with the token in the header, never in a URL
  const clock = o.clock ?? realClock;
  const toSet = async (j: OAuthTokenAnswer): Promise<TokenSet> => {
    const secrets = [j.access_token, j.refresh_token].filter((x): x is string => Boolean(x));
    const info = await http.request<{ portalId?: string | number }>({
      method: "GET",
      path: "/account-info/v3/details",
      anonymous: true,
      headers: { authorization: `Bearer ${j.access_token}` },
      secrets,
    });
    return {
      accessToken: j.access_token,
      ...(j.refresh_token ? { refreshToken: j.refresh_token } : {}),
      ...(j.expires_in ? { expiresAt: new Date(clock.now() + Number(j.expires_in) * 1000).toISOString() } : {}),
      ...(info.json?.portalId ? { accountId: String(info.json.portalId) } : {}),
    };
  };
  return {
    kind: "hubspot",
    authorizeUrl: ({ state }) => {
      const u = new URL("/oauth/authorize", o.appBase ?? HUBSPOT_APP);
      u.searchParams.set("client_id", app.clientId);
      u.searchParams.set("redirect_uri", app.redirectUri);
      u.searchParams.set("scope", (o.scopes ?? HUBSPOT_SCOPES).join(" "));
      const optional = o.optionalScopes ?? HUBSPOT_OPTIONAL_SCOPES;
      if (optional.length) u.searchParams.set("optional_scope", optional.join(" "));
      u.searchParams.set("state", state);
      return u.toString();
    },
    exchange: async (code) => {
      const r = await http.request({
        method: "POST",
        path: "/oauth/v1/token",
        anonymous: true,
        form: {
          grant_type: "authorization_code",
          client_id: app.clientId,
          client_secret: app.clientSecret,
          redirect_uri: app.redirectUri,
          code,
        },
      });
      return toSet(tokenAnswer(r.json, "hubspot oauth"));
    },
    refresh: async (refreshToken) => {
      const r = await http.request({
        method: "POST",
        path: "/oauth/v1/token",
        anonymous: true,
        form: {
          grant_type: "refresh_token",
          client_id: app.clientId,
          client_secret: app.clientSecret,
          refresh_token: refreshToken,
        },
      });
      const set = await toSet(tokenAnswer(r.json, "hubspot oauth"));
      return { ...set, refreshToken: set.refreshToken ?? refreshToken };
    },
    revoke: async (token) => {
      // HubSpot's revoke API takes the token in the path: never shown in errors (redactPath)
      await http
        .request({
          method: "DELETE",
          path: `/oauth/v1/refresh-tokens/${encodeURIComponent(token)}`,
          redactPath: "/oauth/v1/refresh-tokens/{token}",
          secrets: [token],
          anonymous: true,
        })
        .catch(() => {});
    },
  };
}
