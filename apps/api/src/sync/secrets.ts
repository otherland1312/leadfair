// Per-tenant secret store: badge provider credentials are entered once by an admin, stored encrypted
// (AES-256-GCM with a key derived per tenant via HKDF from the `tenant-secrets` subkey of keys.ts),
// bound to one host, and never returned by the API. Server env variables are never reachable from
// tenant configuration.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { Queryable, Tx } from "@leadfair/db";
import type { SecretResolver } from "@leadfair/badge";

export const SECRET_NAME = /^[a-z0-9_-]{1,64}$/;

const tenantKey = (key: Buffer, tenantId: string) =>
  Buffer.from(hkdfSync("sha256", key, Buffer.from(tenantId), Buffer.from("leadfair-tenant-secret-v1"), 32));

/** `key` is the `tenant-secrets` subkey of the server key hierarchy (keys.ts). */
export function sealSecret(
  key: Buffer,
  tenantId: string,
  name: string,
  value: string,
): { ciphertext: Buffer; nonce: Buffer } {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", tenantKey(key, tenantId), nonce);
  c.setAAD(Buffer.from(`${tenantId}:${name}`));
  const ct = Buffer.concat([c.update(value, "utf8"), c.final(), c.getAuthTag()]);
  return { ciphertext: ct, nonce };
}

export function openSecret(key: Buffer, tenantId: string, name: string, ciphertext: Buffer, nonce: Buffer): string {
  const d = createDecipheriv("aes-256-gcm", tenantKey(key, tenantId), nonce);
  d.setAAD(Buffer.from(`${tenantId}:${name}`));
  d.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  return Buffer.concat([d.update(ciphertext.subarray(0, ciphertext.length - 16)), d.final()]).toString("utf8");
}

export async function putSecret(key: Buffer, tx: Tx, name: string, value: string, allowedHost: string, by: string) {
  const { ciphertext, nonce } = sealSecret(key, tx.ctx.tenantId, name, value);
  await tx.q(
    `insert into tenant_secret (tenant_id, name, ciphertext, nonce, allowed_host, updated_by) values ($1, $2, $3, $4, $5, $6)
     on conflict (tenant_id, name) do update set ciphertext = excluded.ciphertext, nonce = excluded.nonce, allowed_host = excluded.allowed_host,
       updated_by = excluded.updated_by, updated_at = now()`,
    [tx.ctx.tenantId, name, ciphertext, nonce, allowedHost.toLowerCase(), by],
  );
}

/** Decrypt every secret a provider config references, as a synchronous resolver for createProvider. */
export async function secretResolver(
  key: Buffer,
  q: Queryable,
  tenantId: string,
  refs: (string | undefined)[],
): Promise<SecretResolver> {
  const names = refs.filter((r): r is string => !!r && r.startsWith("secret:")).map((r) => r.slice(7));
  const map = new Map<string, { value: string; allowedHost: string }>();
  if (names.length) {
    const r = await q.query(
      "select name, ciphertext, nonce, allowed_host from tenant_secret where tenant_id = $1 and name = any($2)",
      [tenantId, names],
    );
    for (const row of r.rows)
      map.set(`secret:${row.name}`, {
        value: openSecret(key, tenantId, row.name, row.ciphertext, row.nonce),
        allowedHost: row.allowed_host,
      });
  }
  return (ref) => map.get(ref);
}
