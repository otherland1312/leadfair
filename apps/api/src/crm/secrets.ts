// Credential encryption at rest (SPEC-12 "per-tenant KMS"): envelope encryption.
//   KMS key --wraps--> per-tenant data key (tenant_key.wrapped_dek) --seals--> CRM tokens and other secrets
// AES-256-GCM everywhere; the additional authenticated data binds a ciphertext to its tenant, its
// purpose and its row, so a sealed token copied to another tenant or row does not decrypt.
// The KMS is chosen in keys.ts (KMS_PROVIDER); the default EnvKms uses a subkey of LEADFAIR_MASTER_KEY.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { Db, Queryable } from "@leadfair/db";

export interface Kms {
  readonly keyId: string;
  generateDataKey(ctx: { tenantId: string }): Promise<{ plaintext: Buffer; wrapped: Buffer }>;
  decrypt(wrapped: Buffer, ctx: { tenantId: string }): Promise<Buffer>;
}

const VERSION = 1;
function seal(key: Buffer, plaintext: Buffer, aad: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([Buffer.from([VERSION]), iv, c.getAuthTag(), ct]);
}
function open(key: Buffer, sealed: Buffer, aad: string): Buffer {
  if (sealed[0] !== VERSION) throw new Error("unknown ciphertext version");
  const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(1, 13));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(sealed.subarray(13, 29));
  return Buffer.concat([d.update(sealed.subarray(29)), d.final()]);
}

/**
 * Wraps tenant data keys with a key held by the server process: the `kms` subkey of the server key
 * hierarchy (keys.ts, LEADFAIR_MASTER_KEY). Works in every mode; a cloud KMS can replace it through the
 * same interface.
 */
export class EnvKms implements Kms {
  readonly keyId = "env:v1";
  private readonly master: Buffer;
  constructor(master: Buffer) {
    if (master.length !== 32) throw new Error("KMS master key must be 32 bytes");
    this.master = master;
  }
  async generateDataKey(ctx: { tenantId: string }) {
    const plaintext = randomBytes(32);
    return { plaintext, wrapped: seal(this.master, plaintext, `tenant:${ctx.tenantId}`) };
  }
  async decrypt(wrapped: Buffer, ctx: { tenantId: string }) {
    return open(this.master, wrapped, `tenant:${ctx.tenantId}`);
  }
}

/** Per-tenant data keys, created on first use, cached unwrapped for a few minutes. */
export class Keyring {
  private cache = new Map<string, { key: Buffer; until: number }>();
  private readonly db: Db;
  readonly kms: Kms;
  constructor(db: Db, kms: Kms) {
    this.db = db;
    this.kms = kms;
  }

  private async dek(tenantId: string, q?: Queryable): Promise<Buffer> {
    const hit = this.cache.get(tenantId);
    if (hit && hit.until > Date.now()) return hit.key;
    const load = async (c: Queryable) =>
      (await c.query("select wrapped_dek, kms_key_id from tenant_key where tenant_id = $1", [tenantId])).rows[0];
    let row = q ? await load(q) : await this.db.read(tenantId, load);
    let created = false;
    if (!row) {
      created = Boolean(q);
      const fresh = await this.kms.generateDataKey({ tenantId });
      const ins = async (c: Queryable) => {
        await c.query(
          "insert into tenant_key (tenant_id, kms_key_id, wrapped_dek) values ($1, $2, $3) on conflict do nothing",
          [tenantId, this.kms.keyId, fresh.wrapped],
        );
        return load(c);
      };
      // inside the caller's transaction if there is one (RLS context already set), else our own
      row = q
        ? await ins(q)
        : await this.db.command({ tenantId, actor: { type: "system", id: "keyring" } }, (tx) => ins(tx.client));
    }
    if (row.kms_key_id !== this.kms.keyId)
      throw new Error(`tenant key was wrapped by ${row.kms_key_id}, this server uses ${this.kms.keyId}`);
    const key = await this.kms.decrypt(row.wrapped_dek as Buffer, { tenantId });
    // a key created inside the caller's (uncommitted) transaction is not cached: it may roll back
    if (!created) this.cache.set(tenantId, { key, until: Date.now() + 5 * 60_000 });
    return key;
  }

  /** purpose + id bind the ciphertext to its row (AAD). */
  async seal(tenantId: string, purpose: string, id: string, value: unknown, q?: Queryable): Promise<Buffer> {
    return seal(await this.dek(tenantId, q), Buffer.from(JSON.stringify(value)), `${tenantId}|${purpose}|${id}`);
  }
  async open<T>(tenantId: string, purpose: string, id: string, sealed: Buffer, q?: Queryable): Promise<T> {
    return JSON.parse(open(await this.dek(tenantId, q), sealed, `${tenantId}|${purpose}|${id}`).toString()) as T;
  }
}
