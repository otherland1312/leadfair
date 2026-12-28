// Authentication of the public API (SPEC-17, ADR-013):
//   - tenant API keys: `Authorization: Bearer lfk_<id>_<secret>`
//   - OAuth 2.1 client credentials (RFC 6749 §4.4 as profiled by OAuth 2.1): the client is an API
//     key (client_id = key id, client_secret = the key). POST /v1/oauth/token returns a short-lived
//     access token `lfat_<JWT>` (HS256, 1 h) whose scopes are a subset of the key's. Every request
//     re-checks that the key is still active (revocation and expiry apply at once) and intersects
//     the token's scopes with the key's current ones.
//   - user tokens (Zitadel OIDC / dev) work as on /api (console use), with MFA rules from the policy
// Tokens are bound to their tenant (claim `tid`), to this API (audience) and to the key (`sub`).
import { randomBytes, randomUUID } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import type { Db } from "@leadfair/db";
import { API_KEY_SCOPES } from "@leadfair/policy";
import { parseApiKey } from "../auth/apikeys.ts";
import { authenticate, type AuthResult, type Principal } from "../auth/principal.ts";
import type { AuthProvider } from "../auth/providers.ts";
import { UUID } from "../http/index.ts";

export const ACCESS_TOKEN_PREFIX = "lfat_";
export const ISSUER = "urn:leadfair:oauth";
const AUDIENCE = "urn:leadfair:api:v1";

export class OAuthIssuer {
  private readonly key: Uint8Array;
  readonly ttlSec: number;
  /** `iss` of the tokens; the OAuth metadata advertises the same value */
  readonly issuer: string;
  constructor(secret: string, ttlSec = 3600, issuer = ISSUER) {
    const buf = Buffer.from(secret, "utf8");
    if (buf.length < 32 || new Set(buf).size < 12)
      throw new Error("OAUTH_TOKEN_SECRET must be at least 32 random characters");
    this.key = new Uint8Array(buf);
    this.ttlSec = ttlSec;
    this.issuer = issuer;
  }
  /**
   * The signing key: OAUTH_TOKEN_SECRET when set, else the subkey the server derives from
   * LEADFAIR_MASTER_KEY (`derived`). Deployed environments (NODE_ENV=production, or LEADFAIR_ENV other
   * than dev/local/test) need one of the two. Local runs without either get a random key per process:
   * tokens die with the process, and nobody can mint them from a public constant.
   */
  static fromEnv(env: Record<string, string | undefined> = process.env, derived?: Buffer): OAuthIssuer {
    const s = env.OAUTH_TOKEN_SECRET || derived?.toString("base64url");
    const deployed =
      env.NODE_ENV === "production" || !["", "dev", "development", "local", "test"].includes(env.LEADFAIR_ENV ?? "");
    if (!s && deployed)
      throw new Error("OAUTH_TOKEN_SECRET or LEADFAIR_MASTER_KEY is required outside local development");
    return new OAuthIssuer(
      s ?? randomBytes(32).toString("base64url"),
      Number(env.OAUTH_TOKEN_TTL_SEC ?? 3600),
      env.PUBLIC_API_URL ? env.PUBLIC_API_URL.replace(/\/$/, "") : ISSUER,
    );
  }
  async issue(c: {
    keyId: string;
    tenantId: string;
    scopes: readonly string[];
  }): Promise<{ token: string; expiresIn: number }> {
    const jwt = await new SignJWT({ tid: c.tenantId, scope: c.scopes.join(" ") })
      .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
      .setIssuer(this.issuer)
      .setAudience(AUDIENCE)
      .setSubject(c.keyId)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${this.ttlSec}s`)
      .sign(this.key);
    return { token: `${ACCESS_TOKEN_PREFIX}${jwt}`, expiresIn: this.ttlSec };
  }
  async verify(token: string): Promise<{ keyId: string; tenantId: string; scopes: string[] } | null> {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;
    try {
      const { payload } = await jwtVerify(token.slice(ACCESS_TOKEN_PREFIX.length), this.key, {
        issuer: this.issuer,
        audience: AUDIENCE,
        algorithms: ["HS256"],
        typ: "at+jwt",
      });
      if (typeof payload.sub !== "string" || typeof payload.tid !== "string" || typeof payload.scope !== "string")
        return null;
      return { keyId: payload.sub, tenantId: payload.tid, scopes: payload.scope.split(" ").filter(Boolean) };
    } catch {
      return null;
    }
  }
}

/** Bearer token -> principal for /v1 (API key, OAuth access token, or a user login). */
export async function authenticateV1(
  db: Db,
  providers: AuthProvider[],
  oauth: OAuthIssuer,
  authorization: string | undefined,
  tenantHeader: string | undefined,
): Promise<AuthResult> {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (m && m[1]!.startsWith(ACCESS_TOKEN_PREFIX)) {
    const claims = await oauth.verify(m[1]!);
    if (!claims || !UUID.test(claims.keyId) || !UUID.test(claims.tenantId)) return { kind: "invalid" };
    const row = (await db.unscoped("select * from auth_api_key_active($1)", [claims.keyId])).rows[0];
    if (!row || row.tenant_id !== claims.tenantId) return { kind: "invalid" };
    if (tenantHeader && tenantHeader !== row.tenant_id) return { kind: "forbidden_tenant" };
    const keyScopes = new Set(
      (row.scopes as string[]).filter((s) => (API_KEY_SCOPES as readonly string[]).includes(s)),
    );
    const scopes = claims.scopes.filter((s) => keyScopes.has(s));
    const principal: Principal = {
      kind: "apikey",
      role: "integration",
      tenantId: row.tenant_id,
      eventScopes: row.event_scopes,
      mfa: false,
      scopes,
      actor: { type: "apikey", id: claims.keyId },
      ref: `apikey:${claims.keyId}`,
      label: row.name,
    };
    return { kind: "principal", principal };
  }
  return authenticate(db, providers, authorization, tenantHeader);
}

/** Client authentication at the token endpoint: the API key is the client secret. */
export async function authenticateClient(
  db: Db,
  clientId: string,
  clientSecret: string,
): Promise<{ keyId: string; tenantId: string; scopes: string[] } | null> {
  const k = parseApiKey(clientSecret);
  if (!k || k.id !== clientId.toLowerCase()) return null;
  const row = (await db.unscoped("select * from auth_api_key($1, $2)", [k.id, k.secretHash])).rows[0];
  if (!row) return null;
  await db.unscoped("select * from auth_touch_api_key($1)", [k.id]);
  return {
    keyId: k.id,
    tenantId: row.tenant_id,
    scopes: (row.scopes as string[]).filter((s) => (API_KEY_SCOPES as readonly string[]).includes(s)),
  };
}
