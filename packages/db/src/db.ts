// Tenant-scoped transactions (ADR-004). Every query against tenant data runs inside
// Db.read / Db.command, which set `app.tenant_id` with set_config(..., is_local = true), i.e.
// SET LOCAL: the setting dies with the transaction and never leaks to the next pool checkout.
// Db.command is the single write path (SPEC-06): domain rows + audit_log + outbox_event (+ jobs)
// commit or roll back together.
import pg from "pg";
import { appendAudit, type Actor } from "./audit.ts";

export type Queryable = Pick<pg.PoolClient, "query">;

export interface CommandContext {
  tenantId: string;
  actor: Actor;
  requestId?: string;
  runId?: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class Tx {
  readonly client: pg.PoolClient;
  readonly ctx: CommandContext;
  constructor(client: pg.PoolClient, ctx: CommandContext) {
    this.client = client;
    this.ctx = ctx;
  }
  q<R extends pg.QueryResultRow = any>(sql: string, params: unknown[] = []) {
    return this.client.query<R>(sql, params);
  }
  /** SPEC-16: append to the tenant's hash chain in this transaction. */
  audit(action: string, entity: string, entityId: string, diff: Record<string, unknown> = {}) {
    return appendAudit(this.client, {
      tenantId: this.ctx.tenantId,
      actor: this.ctx.actor,
      action,
      entity,
      entityId,
      diff,
      requestId: this.ctx.requestId ?? null,
      runId: this.ctx.runId ?? null,
    });
  }
  async outbox(type: string, aggregateId: string, payload: Record<string, unknown>) {
    await this.q("insert into outbox_event (tenant_id, type, aggregate_id, payload) values ($1, $2, $3, $4)", [
      this.ctx.tenantId,
      type,
      aggregateId,
      payload,
    ]);
  }
}

/** default bounded wait for a pool connection (PG_POOL_WAIT_MS). pg's own default is "forever". */
export const POOL_WAIT_MS = 5_000;

/**
 * The database cannot serve this request right now: the pool had no free connection within the
 * bounded wait (pool_timeout), or the server refused a new connection (server_full, SQLSTATE 53300).
 * Transient: the API maps it to 503 + Retry-After, jobs fail the attempt and retry with backoff.
 */
export class DbUnavailableError extends Error {
  readonly reason: "pool_timeout" | "server_full";
  constructor(reason: "pool_timeout" | "server_full", message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "DbUnavailableError";
    this.reason = reason;
  }
}

/**
 * One tenant already holds its fair share of the pool (perTenantMax connections) and its
 * turn did not come within the bounded wait, or too many of its requests are queued. The API maps
 * it to 429 + Retry-After; other tenants are not affected.
 */
export class TenantBusyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantBusyError";
  }
}

/** default fair share: 40 % of the pool, at least 2 connections. */
export const tenantShare = (poolMax: number) => Math.max(2, Math.ceil(poolMax * 0.4));

export interface DbOptions {
  /** concurrent connections one tenant may hold (default tenantShare(pool max)) */
  perTenantMax?: number;
  /** how long a tenant's transaction waits for its turn (default: the pool wait) */
  tenantWaitMs?: number;
  /** queued transactions per tenant beyond which new ones fail at once (default 4 x perTenantMax) */
  tenantQueueMax?: number;
  /**
   * graphile-worker task namespace (packages/jobs) for jobs that SQL enqueues itself (webhook
   * fan-out, migration 0500 webhook_emit). Set per transaction as app.job_ns; default "lf".
   */
  jobNamespace?: string;
}

class TenantGate {
  private active = new Map<string, number>();
  private queues = new Map<string, Array<{ go: () => void; timer: NodeJS.Timeout }>>();
  readonly max: number;
  readonly waitMs: number;
  readonly queueMax: number;
  constructor(max: number, waitMs: number, queueMax: number) {
    this.max = max;
    this.waitMs = waitMs;
    this.queueMax = queueMax;
  }
  inUse(tenantId: string) {
    return this.active.get(tenantId) ?? 0;
  }
  async enter(tenantId: string): Promise<void> {
    const n = this.active.get(tenantId) ?? 0;
    if (n < this.max) {
      this.active.set(tenantId, n + 1);
      return;
    }
    const q = this.queues.get(tenantId) ?? [];
    if (q.length >= this.queueMax)
      throw new TenantBusyError(
        `tenant holds its share of database connections (${this.max}) and ${q.length} transactions are queued`,
      );
    this.queues.set(tenantId, q);
    await new Promise<void>((resolve, reject) => {
      const item = {
        go: resolve,
        timer: setTimeout(() => {
          const i = q.indexOf(item);
          if (i >= 0) q.splice(i, 1);
          if (!q.length) this.queues.delete(tenantId);
          reject(
            new TenantBusyError(
              `tenant holds its share of database connections (${this.max}); no turn within ${this.waitMs} ms`,
            ),
          );
        }, this.waitMs),
      };
      item.timer.unref?.();
      q.push(item);
    });
  }
  leave(tenantId: string) {
    const q = this.queues.get(tenantId);
    const next = q?.shift();
    if (next) {
      if (!q!.length) this.queues.delete(tenantId);
      clearTimeout(next.timer);
      next.go(); // the slot passes to the next waiter of this tenant
      return;
    }
    const n = (this.active.get(tenantId) ?? 1) - 1;
    if (n <= 0) this.active.delete(tenantId);
    else this.active.set(tenantId, n);
  }
}

export class Db {
  readonly pool: pg.Pool;
  private gate: TenantGate;
  readonly jobNamespace: string;
  constructor(pool: pg.Pool, o: DbOptions = {}) {
    this.pool = pool;
    this.jobNamespace = o.jobNamespace ?? "lf";
    if (!/^[a-z0-9]{1,32}$/.test(this.jobNamespace)) throw new Error("jobNamespace must be [a-z0-9]{1,32}");
    // never queue forever on a full pool (pg-pool reads the option on every connect)
    if (!pool.options.connectionTimeoutMillis) pool.options.connectionTimeoutMillis = POOL_WAIT_MS;
    const max = o.perTenantMax ?? tenantShare(pool.options.max ?? 10);
    this.gate = new TenantGate(
      max,
      o.tenantWaitMs ?? pool.options.connectionTimeoutMillis,
      o.tenantQueueMax ?? 4 * max,
    );
  }
  static connect(url: string, max = 10, waitMs = POOL_WAIT_MS, o: DbOptions = {}) {
    return new Db(
      new pg.Pool({ connectionString: url, max, connectionTimeoutMillis: waitMs, application_name: "leadfair" }),
      o,
    );
  }
  /** the fair-share limit and how many connections a tenant holds now */
  get perTenantMax() {
    return this.gate.max;
  }
  tenantInUse(tenantId: string) {
    return this.gate.inUse(tenantId);
  }

  /** Check out a client; pool exhaustion and a full server become DbUnavailableError. */
  async acquire(): Promise<pg.PoolClient> {
    try {
      return await this.pool.connect();
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === "53300") {
        throw new DbUnavailableError(
          "server_full",
          "database server has no free connection slots (53300 too_many_connections)",
          e,
        );
      }
      if (/timeout exceeded when trying to connect|connection timeout/i.test(err.message)) {
        const o = this.pool.options;
        throw new DbUnavailableError(
          "pool_timeout",
          `no database connection free within ${o.connectionTimeoutMillis} ms (pool max ${o.max}, ${this.pool.waitingCount} waiting)`,
          e,
        );
      }
      throw e;
    }
  }

  private async inTx<T>(tenantId: string, readOnly: boolean, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    if (!UUID.test(tenantId)) throw new Error("tenant id must be a uuid");
    await this.gate.enter(tenantId);
    let c: pg.PoolClient;
    try {
      c = await this.acquire();
    } catch (e) {
      this.gate.leave(tenantId);
      throw e;
    }
    try {
      await c.query(readOnly ? "begin read only" : "begin");
      await c.query("select set_config('app.tenant_id', $1, true), set_config('app.job_ns', $2, true)", [
        tenantId,
        this.jobNamespace,
      ]);
      const out = await fn(c);
      await c.query("commit");
      return out;
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
      this.gate.leave(tenantId);
    }
  }

  /** Read-only transaction scoped to one tenant. */
  read<T>(tenantId: string, fn: (q: Queryable) => Promise<T>): Promise<T> {
    return this.inTx(tenantId, true, fn);
  }

  /** The command handler: one transaction, tenant-scoped, audited. */
  command<T>(ctx: CommandContext, fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inTx(ctx.tenantId, false, (c) => fn(new Tx(c, ctx)));
  }

  /**
   * Pre-tenant lookups through the SECURITY DEFINER auth_* functions only. `gate`: the
   * credential the lookup is for (api key id, identity); one credential's flood then queues on its
   * own gate instead of in front of every other request in the pool.
   * ensure_user: first login; auth_api_key_active: OAuth token check; sched_tenant_ids and
   * maintenance_tenants: tenant ids only, for the per-tenant fan-out of scheduled jobs.
   * migration 0730: auth_memberships_v2, auth_session_*, auth_link_*, auth_invite_tenant, auth_join_tenant, auth_mfa_*, ensure_user_named.
   */
  async unscoped<R extends pg.QueryResultRow = any>(sql: string, params: unknown[], gate?: string) {
    if (
      !/^\s*select \* from (auth_api_key|auth_api_key_active|auth_memberships|auth_touch_api_key|ensure_user|sched_tenant_ids|maintenance_tenants|auth_memberships_v2|auth_session_[a-z_]+|auth_link_[a-z_]+|auth_invite_tenant|auth_join_tenant|auth_mfa_[a-z_]+|auth_offboarded|ensure_user_named)\(/i.test(
        sql,
      )
    ) {
      throw new Error("unscoped queries are limited to the auth_* lookup functions");
    }
    const key = gate ? `auth:${gate}` : null;
    if (key) await this.gate.enter(key);
    try {
      const c = await this.acquire();
      try {
        return await c.query<R>(sql, params);
      } finally {
        c.release();
      }
    } finally {
      if (key) this.gate.leave(key);
    }
  }

  end() {
    return this.pool.end();
  }
}
