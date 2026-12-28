// Server key hierarchy. One master key (LEADFAIR_MASTER_KEY, 32 random bytes, base64) is the root of
// every key the server uses at rest or for signing; each purpose gets its own subkey through HKDF-SHA256
// with a fixed label, so the subkeys are independent of each other:
//
//   LEADFAIR_MASTER_KEY
//     ├─ kms             wraps the per-tenant data keys (crm/secrets.ts Keyring): CRM tokens, webhook
//     │                  secrets, sealed card images
//     ├─ tenant-secrets  badge provider credentials (sync/secrets.ts)
//     ├─ hash            per-tenant HMAC keys: input hashes, DOI / unsubscribe tokens, signed photo URLs
//     ├─ totp            TOTP seeds of second-factor sign-in (auth/totp.ts)
//     ├─ dkim            DKIM private keys of customer sending domains (mail/domains.ts)
//     └─ oauth-token     signing key of /v1 OAuth access tokens (unless OAUTH_TOKEN_SECRET is set)
//
// There is no built-in fallback key: the server refuses to start without a valid master key, in every
// mode. `pnpm setup:env` generates one for local development. Rotating the master key makes every
// sealed value unreadable; see docs/self-hosting.md ("Keys").
//
// KMS_PROVIDER selects who wraps the tenant data keys. `env` (default) uses the `kms` subkey above. A
// cloud KMS (AWS KMS, Google Cloud KMS) can implement the same `Kms` interface (crm/secrets.ts) later.
import { hkdfSync, randomBytes } from "node:crypto";
import { EnvKms, type Kms } from "./crm/secrets.ts";

export const KEY_PURPOSES = ["kms", "tenant-secrets", "hash", "totp", "dkim", "oauth-token"] as const;
export type KeyPurpose = (typeof KEY_PURPOSES)[number];

const SALT = Buffer.from("leadfair-key-hierarchy");

/** Parse a 32-byte key given as base64 or base64url; null when it is not exactly 32 bytes. */
export function parseKey32(raw: string | undefined): Buffer | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!/^[A-Za-z0-9+/_-]{43}=?$/.test(s)) return null;
  const buf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  return buf.length === 32 ? buf : null;
}

export class ServerKeys {
  private readonly master: Buffer;
  private readonly cache = new Map<KeyPurpose, Buffer>();

  constructor(master: Buffer) {
    if (master.length !== 32) throw new Error("the master key must be 32 bytes");
    // a key typed by hand or a placeholder has few distinct bytes; 32 random bytes almost never do
    if (new Set(master).size < 16)
      throw new Error(
        "the master key is not random enough: generate it with `pnpm setup:env` or `openssl rand -base64 32`",
      );
    this.master = Buffer.from(master);
  }

  /** LEADFAIR_MASTER_KEY from the environment. Required in every mode. */
  static fromEnv(env: Record<string, string | undefined> = process.env): ServerKeys {
    const raw = env.LEADFAIR_MASTER_KEY;
    if (!raw)
      throw new Error(
        "LEADFAIR_MASTER_KEY is not set: run `pnpm setup:env`, or set 32 random bytes as base64 (`openssl rand -base64 32`)",
      );
    const key = parseKey32(raw);
    if (!key) throw new Error("LEADFAIR_MASTER_KEY must be 32 bytes, base64 encoded (`openssl rand -base64 32`)");
    return new ServerKeys(key);
  }

  /** A fresh random hierarchy (tests and throw-away local runs). */
  static random(): ServerKeys {
    return new ServerKeys(randomBytes(32));
  }

  /** The 32-byte subkey of one purpose. */
  derive(purpose: KeyPurpose): Buffer {
    let k = this.cache.get(purpose);
    if (!k) {
      k = Buffer.from(hkdfSync("sha256", this.master, SALT, Buffer.from(`leadfair/${purpose}/v1`), 32));
      this.cache.set(purpose, k);
    }
    return k;
  }

  /** The server secret of the per-tenant HMAC keys (repo.tenantHashKey), as a string. */
  get hashSecret(): string {
    return this.derive("hash").toString("base64url");
  }
}

/** The KMS that wraps tenant data keys, chosen by KMS_PROVIDER (default `env`). */
export function makeKms(keys: ServerKeys, env: Record<string, string | undefined> = process.env): Kms {
  const provider = env.KMS_PROVIDER || "env";
  if (provider === "env") return new EnvKms(keys.derive("kms"));
  throw new Error(
    `KMS_PROVIDER=${provider} is not supported; use env (a cloud KMS adapter implements the Kms interface in apps/api/src/crm/secrets.ts)`,
  );
}
