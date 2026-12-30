// @relation(REQ-F-062, scope=file)
// Postgres side of the connector framework: integration rows, mappings, schema cache, the step
// journal and the shared token-bucket rate limiter (SPEC-12). Every call is its own
// short transaction; no transaction stays open across CRM HTTP calls (except the token refresh,
// which holds the integration row lock so that only one worker refreshes).
import type { Db, Queryable, Tx } from "@leadfair/db";
import { MappingDoc } from "@leadfair/domain";
import {
  ConnectorError,
  currentMeter,
  reserve,
  stepHeld,
  stepLost,
  type JournalEntry,
  type RateLimitPolicy,
  type RateLimiter,
  type RemoteRef,
  type RemoteSchema,
  type StepJournal,
} from "@leadfair/connector-sdk";

export interface IntegrationRow {
  id: string;
  /** connector kind (crm/connectors.ts) */
  kind: string;
  authKind: "oauth" | "private_app";
  status: "pending" | "active" | "error" | "disconnected";
  name: string;
  accountId: string | null;
  instanceUrl: string | null;
  config: { mode?: string; loginUrl?: string; apiVersion?: string };
  hasSecret: boolean;
  tokenExpiresAt: string | null;
  scopes: string[] | null;
  lastError: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  connectedAt: string | null;
}

const iso = (d: unknown) => (d ? new Date(d as string).toISOString() : null);
export const toIntegration = (r: any): IntegrationRow => ({
  id: r.id,
  kind: r.kind,
  authKind: r.auth_kind,
  status: r.status,
  name: r.name,
  accountId: r.account_id,
  instanceUrl: r.instance_url,
  config: r.config ?? {},
  hasSecret: r.secret !== null && r.secret !== undefined,
  tokenExpiresAt: iso(r.token_expires_at),
  scopes: r.scopes,
  lastError: r.last_error,
  createdBy: r.created_by,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
  connectedAt: iso(r.connected_at),
});

export async function getIntegration(q: Queryable, tenantId: string, id: string) {
  const r = await q.query("select * from integration where tenant_id = $1 and id = $2", [tenantId, id]);
  return r.rows[0] ? { row: toIntegration(r.rows[0]), secret: r.rows[0].secret as Buffer | null } : null;
}

/** The tenant's current CRM target: the active integration, or one in error (needs a reconnect). */
export async function activeIntegration(q: Queryable, tenantId: string) {
  const r = await q.query(
    "select * from integration where tenant_id = $1 and status in ('active', 'error') order by (status = 'active') desc, updated_at desc limit 1",
    [tenantId],
  );
  return r.rows[0] ? { row: toIntegration(r.rows[0]), secret: r.rows[0].secret as Buffer | null } : null;
}

export async function listIntegrations(q: Queryable, tenantId: string) {
  return (
    await q.query("select * from integration where tenant_id = $1 order by created_at desc", [tenantId])
  ).rows.map(toIntegration);
}

export async function activeMapping(
  q: Queryable,
  tenantId: string,
  integrationId: string,
): Promise<{ version: number; doc: MappingDoc } | null> {
  const r = await q.query(
    "select version, doc from crm_mapping where tenant_id = $1 and integration_id = $2 and status = 'active'",
    [tenantId, integrationId],
  );
  return r.rows[0] ? { version: r.rows[0].version, doc: MappingDoc.parse(r.rows[0].doc) } : null;
}

export async function saveMapping(tx: Tx, integrationId: string, doc: MappingDoc, o: { activate: boolean }) {
  const t = tx.ctx.tenantId;
  const v = (
    await tx.q(
      "select coalesce(max(version), 0) + 1 as v from crm_mapping where tenant_id = $1 and integration_id = $2",
      [t, integrationId],
    )
  ).rows[0].v as number;
  if (o.activate)
    await tx.q(
      "update crm_mapping set status = 'retired' where tenant_id = $1 and integration_id = $2 and status = 'active'",
      [t, integrationId],
    );
  await tx.q(
    "insert into crm_mapping (tenant_id, integration_id, version, status, doc, created_by, activated_by, activated_at) values ($1, $2, $3, $4, $5, $6, $7, $8)",
    [
      t,
      integrationId,
      v,
      o.activate ? "active" : "draft",
      doc,
      actorRef(tx),
      o.activate ? actorRef(tx) : null,
      o.activate ? new Date().toISOString() : null,
    ],
  );
  await tx.audit(o.activate ? "mapping.activated" : "mapping.created", "crm_mapping", `${integrationId}:${v}`, {
    version: v,
    mode: doc.mode,
    objects: doc.objects.map((x) => x.object),
  });
  return v;
}

export const actorRef = (tx: Tx) => `${tx.ctx.actor.type}:${tx.ctx.actor.id}`;

export async function cachedSchema(
  q: Queryable,
  tenantId: string,
  integrationId: string,
  maxAgeMs = 3_600_000,
): Promise<RemoteSchema | null> {
  const r = await q.query(
    "select schema, fetched_at from crm_schema_cache where tenant_id = $1 and integration_id = $2",
    [tenantId, integrationId],
  );
  if (!r.rows[0] || Date.now() - new Date(r.rows[0].fetched_at).getTime() > maxAgeMs) return null;
  return r.rows[0].schema as RemoteSchema;
}

export async function storeSchema(tx: Tx, integrationId: string, s: RemoteSchema) {
  await tx.q(
    `insert into crm_schema_cache (tenant_id, integration_id, schema, fetched_at) values ($1, $2, $3, now())
     on conflict (tenant_id, integration_id) do update set schema = excluded.schema, fetched_at = now()`,
    [tx.ctx.tenantId, integrationId, s],
  );
}

// @relation(REQ-F-062, scope=range_start)
// ---------------------------------------------------------------- step journal
/**
 * One worker's view of the journal. `begin` claims the step with a lease: it refuses a step
 * another owner holds with a live lease and takes over an expired one; `commit` is refused only while
 * another owner holds the step with a live lease (or committed it to another record); `abort` is
 * fenced by the owner; `renew` is the heartbeat. The lease must exceed the longest single CRM call
 * (HTTP timeout 20 s), so a write started under a valid lease ends before anyone can take over.
 */
export class PgStepJournal implements StepJournal {
  private readonly db: Db;
  private readonly tenantId: string;
  private readonly integration: string;
  readonly owner: string;
  private readonly leaseMs: number;
  constructor(db: Db, tenantId: string, integrationKey: string, owner = "local", leaseMs = 60_000) {
    this.db = db;
    this.tenantId = tenantId;
    this.integration = integrationKey;
    this.owner = owner;
    this.leaseMs = leaseMs;
  }
  private ctx() {
    return { tenantId: this.tenantId, actor: { type: "system" as const, id: "crm-push" } };
  }
  async get(key: string): Promise<JournalEntry | undefined> {
    const r = await this.db.read(this.tenantId, (q) =>
      q.query(
        "select crm_id, action, remote_object, patched, committed_at, owner, extract(epoch from begun_at) * 1000 as begun from crm_link where tenant_id = $1 and integration = $2 and idem_key = $3",
        [this.tenantId, this.integration, key],
      ),
    );
    const x = r.rows[0];
    if (!x) return undefined;
    if (!x.committed_at) return { state: "begun", begunAt: Number(x.begun), ...(x.owner ? { owner: x.owner } : {}) };
    return {
      state: "committed",
      ref: { object: x.remote_object ?? "", id: x.crm_id },
      action: x.action,
      patched: x.patched ?? [],
    };
  }
  async begin(key: string) {
    const r = await this.db.command(this.ctx(), (tx) =>
      tx.q(
        `insert into crm_link (tenant_id, integration, idem_key, owner, lease_until, begun_at) values ($1, $2, $3, $4, now() + ($5 || ' milliseconds')::interval, now())
         on conflict (tenant_id, integration, idem_key) do update set owner = excluded.owner, lease_until = excluded.lease_until, begun_at = now()
           where crm_link.committed_at is null and (crm_link.owner is null or crm_link.owner = excluded.owner or crm_link.lease_until is null or crm_link.lease_until < now())
         returning 1`,
        [this.tenantId, this.integration, key, this.owner, String(this.leaseMs)],
      ),
    );
    if (r.rowCount) return;
    const cur = (
      await this.db.read(this.tenantId, (q) =>
        q.query(
          "select committed_at, extract(epoch from (lease_until - now())) * 1000 as left from crm_link where tenant_id = $1 and integration = $2 and idem_key = $3",
          [this.tenantId, this.integration, key],
        ),
      )
    ).rows[0];
    if (cur?.committed_at) return;
    throw stepHeld(Math.ceil(Number(cur?.left ?? 1000)));
  }
  async abort(key: string) {
    await this.db.command(this.ctx(), (tx) =>
      tx.q(
        "delete from crm_link where tenant_id = $1 and integration = $2 and idem_key = $3 and committed_at is null and (owner = $4 or owner is null)",
        [this.tenantId, this.integration, key, this.owner],
      ),
    );
  }
  async commit(key: string, e: { ref: RemoteRef; action: "created" | "updated"; patched?: string[] }) {
    const r = await this.db.command(this.ctx(), (tx) =>
      tx.q(
        `insert into crm_link (tenant_id, integration, idem_key, crm_id, action, remote_object, patched, committed_at, owner) values ($1, $2, $3, $4, $5, $6, $7, now(), $8)
         on conflict (tenant_id, integration, idem_key) do update set crm_id = excluded.crm_id, action = excluded.action, remote_object = excluded.remote_object, patched = excluded.patched, committed_at = now(), lease_until = null, owner = excluded.owner
           where crm_link.owner is null or crm_link.owner = excluded.owner
              or (crm_link.committed_at is null and (crm_link.lease_until is null or crm_link.lease_until < now()))
              or (crm_link.committed_at is not null and crm_link.crm_id = excluded.crm_id)
         returning 1`,
        [this.tenantId, this.integration, key, e.ref.id, e.action, e.ref.object, e.patched ?? [], this.owner],
      ),
    );
    if (!r.rowCount) throw stepLost();
  }
  async renew() {
    await this.db.command(this.ctx(), (tx) =>
      tx.q(
        "update crm_link set lease_until = now() + ($4 || ' milliseconds')::interval where tenant_id = $1 and integration = $2 and owner = $3 and committed_at is null",
        [this.tenantId, this.integration, this.owner, String(this.leaseMs)],
      ),
    );
  }
  // @relation(REQ-F-062, scope=range_start)
  /**
   * the push of this owner ended; its begun steps may be taken over after a short grace (a write
   * whose request timed out on our side may still land at the CRM for a moment). They stay begun, so the
   * next owner searches before it writes.
   */
  async release(graceMs = 5_000) {
    await this.db.command(this.ctx(), (tx) =>
      tx.q(
        "update crm_link set lease_until = least(lease_until, now() + ($4 || ' milliseconds')::interval) where tenant_id = $1 and integration = $2 and owner = $3 and committed_at is null",
        [this.tenantId, this.integration, this.owner, String(graceMs)],
      ),
    );
  }
  // @relation(REQ-F-062, scope=range_end)
}
// @relation(REQ-F-062, scope=range_end)

// ---------------------------------------------------------------- rate limiter (per tenant + integration)
export class PgRateLimiter implements RateLimiter {
  private readonly db: Db;
  private readonly tenantId: string;
  private readonly key: string;
  private readonly policy: RateLimitPolicy;
  private readonly sleep: (ms: number) => Promise<void>;
  constructor(
    db: Db,
    tenantId: string,
    key: string,
    policy: RateLimitPolicy,
    sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  ) {
    this.db = db;
    this.tenantId = tenantId;
    this.key = key;
    this.policy = policy;
    this.sleep = sleep;
  }
  async acquire(bucket: string, cost = 1) {
    const b = this.policy.buckets[bucket] ?? this.policy.buckets.default!;
    const name = this.policy.buckets[bucket] ? bucket : "default";
    const wait = await this.db.command(
      { tenantId: this.tenantId, actor: { type: "system", id: "rate-limit" } },
      async (tx) => {
        await tx.q(
          "insert into crm_rate_limit (tenant_id, integration_key, bucket, tokens) values ($1, $2, $3, $4) on conflict do nothing",
          [this.tenantId, this.key, name, b.capacity],
        );
        const row = (
          await tx.q(
            "select tokens, extract(epoch from updated_at) * 1000 as at, extract(epoch from paused_until) * 1000 as paused, extract(epoch from clock_timestamp()) * 1000 as now from crm_rate_limit where tenant_id = $1 and integration_key = $2 and bucket = $3 for update",
            [this.tenantId, this.key, name],
          )
        ).rows[0];
        const now = Number(row.now);
        const r = reserve(
          { tokens: Number(row.tokens), updatedAt: Number(row.at), pausedUntil: Number(row.paused ?? 0) },
          b,
          cost,
          now,
        );
        if (r.waitMs > this.policy.maxInlineWaitMs) return r.waitMs; // refused: no reservation
        await tx.q(
          "update crm_rate_limit set tokens = $4, updated_at = to_timestamp($5 / 1000.0) where tenant_id = $1 and integration_key = $2 and bucket = $3",
          [this.tenantId, this.key, name, r.tokens, now],
        );
        return -r.waitMs;
      },
    );
    if (wait > 0)
      throw new ConnectorError(`rate limited (${name}): wait ${wait} ms`, true, 429, {
        code: "RATE_LIMIT",
        rateLimited: true,
        retryAfterMs: wait,
      });
    if (wait < 0) {
      currentMeter()?.addRateLimited(-wait);
      await this.sleep(-wait);
    }
    return -wait;
  }
  async pause(untilMs: number, reason: string) {
    // a pause stops every bucket of the integration
    await this.db.command({ tenantId: this.tenantId, actor: { type: "system", id: "rate-limit" } }, async (tx) => {
      for (const [bucket, b] of Object.entries(this.policy.buckets)) {
        await tx.q(
          `insert into crm_rate_limit (tenant_id, integration_key, bucket, tokens, paused_until, pause_reason) values ($1, $2, $3, $4, to_timestamp($5 / 1000.0), $6)
           on conflict (tenant_id, integration_key, bucket) do update set paused_until = greatest(coalesce(crm_rate_limit.paused_until, to_timestamp(0)), excluded.paused_until), pause_reason = excluded.pause_reason`,
          [this.tenantId, this.key, bucket, b.capacity, untilMs, reason.slice(0, 200)],
        );
      }
    });
  }
}
