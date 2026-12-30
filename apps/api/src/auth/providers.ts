// SPEC-20 identity. AuthProvider verifies a bearer token and returns an Identity; tenant, role
// and event scopes come from Core memberships, not from the IdP (SPEC-20: membership is Core data).
//  - ZitadelOidcProvider: production (ADR-013). Verifies JWT access tokens against the issuer JWKS.
//  - DevAuthProvider: local dev and tests. HS256 tokens from POST /api/dev/login. Never in production.
import { SignJWT, createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export interface Identity {
  issuer: string;
  subject: string;
  email?: string;
  // @relation(REQ-NF-045, scope=range_start)
  /** a second factor was used in this login */
  mfa: boolean;
  // @relation(REQ-NF-045, scope=range_end)
}

export interface AuthProvider {
  readonly name: string;
  verify(token: string): Promise<Identity | null>;
}

// RFC 8176 values that mean "more than a password". Zitadel emits mfa/otp/u2f/user for 2FA and passkeys.
const MFA_AMR = new Set(["mfa", "otp", "hwk", "swk", "u2f", "user", "sms"]);
export const amrHasMfa = (amr: unknown) =>
  Array.isArray(amr) && amr.some((v) => typeof v === "string" && MFA_AMR.has(v));

export interface OidcOptions {
  issuer: string;
  audience?: string;
  /** default: `${issuer}/oauth/v2/keys` (Zitadel) */
  jwks?: JWTVerifyGetKey;
  /** Set only when the IdP login policy forces MFA for every login and the access token carries no amr. */
  assumeMfa?: boolean;
  clockToleranceSec?: number;
}

export class ZitadelOidcProvider implements AuthProvider {
  readonly name = "zitadel";
  private o: OidcOptions;
  private jwks: JWTVerifyGetKey;
  constructor(o: OidcOptions) {
    this.o = o;
    this.jwks = o.jwks ?? createRemoteJWKSet(new URL(`${o.issuer.replace(/\/$/, "")}/oauth/v2/keys`));
  }
  async verify(token: string): Promise<Identity | null> {
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, {
        issuer: this.o.issuer,
        audience: this.o.audience || undefined,
        algorithms: ["RS256", "ES256", "EdDSA"],
        clockTolerance: this.o.clockToleranceSec ?? 30,
        requiredClaims: ["sub", "exp"],
      }));
    } catch {
      return null;
    }
    return {
      issuer: this.o.issuer,
      subject: payload.sub!,
      email: typeof payload.email === "string" ? payload.email : undefined,
      mfa: this.o.assumeMfa === true || amrHasMfa(payload.amr),
    };
  }
}

export const DEV_ISSUER = "urn:leadfair:dev";

export class DevAuthProvider implements AuthProvider {
  readonly name = "dev";
  private key: Uint8Array;
  constructor(secret: string) {
    if (process.env.NODE_ENV === "production") throw new Error("DevAuthProvider is refused in production");
    if (secret.length < 32) throw new Error("DEV_AUTH_SECRET must be at least 32 characters");
    this.key = new TextEncoder().encode(secret);
  }
  async issue(email: string, opts: { mfa?: boolean; ttlSec?: number } = {}): Promise<string> {
    const sub = email.trim().toLowerCase();
    return new SignJWT({ email: sub, amr: opts.mfa === false ? ["pwd"] : ["pwd", "mfa"] })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(DEV_ISSUER)
      .setSubject(sub)
      .setIssuedAt()
      .setExpirationTime(`${opts.ttlSec ?? 12 * 3600}s`)
      .sign(this.key);
  }
  async verify(token: string): Promise<Identity | null> {
    try {
      const { payload } = await jwtVerify(token, this.key, {
        issuer: DEV_ISSUER,
        algorithms: ["HS256"],
        requiredClaims: ["sub", "exp"],
      });
      return {
        issuer: DEV_ISSUER,
        subject: payload.sub!,
        email: payload.email as string | undefined,
        mfa: amrHasMfa(payload.amr),
      };
    } catch {
      return null;
    }
  }
}
