// JobRunner seam (ADR-005 amendment). MVP: graphile-worker on Postgres. v1: Temporal.
// Handlers are idempotent activities: (payload, ctx) -> void, throw to retry. They know nothing
// about graphile-worker, so moving them to Temporal activities is a runner swap, not a rewrite.
// Payloads carry ids only (tenant, lead, trace) - never PII - because the job tables sit outside
// tenant RLS.
import pg from "pg";
import { parseCronItems, run, type Runner, type Task } from "graphile-worker";

export type JobPayload = { tenantId: string } & Record<string, string>;

export interface JobContext {
  attempt: number;
  maxAttempts: number;
  jobId: string;
  /** true on the final attempt: handlers record a terminal error instead of throwing */
  lastAttempt: boolean;
}

export type JobHandler = (payload: JobPayload, ctx: JobContext) => Promise<void>;

export interface EnqueueOptions {
  /** de-duplicates pending jobs with the same key (graphile job_key, replace mode) */
  jobKey?: string;
  /** jobs with the same queue run one at a time, in order */
  queue?: string;
  runAt?: Date;
  maxAttempts?: number;
}

export interface RegisterOptions {
  /**
   * Worker pool: each pool is its own graphile-worker runner with its own
   * concurrency, so slow jobs of one kind (webhook deliveries to a hanging receiver) never take the
   * slots of another (the CRM push). Default: "default".
   */
  pool?: string;
  /** recurring schedule (cron pattern, UTC); the job runs with payload {tenantId: "*"} */
  cron?: string;
}

export interface JobRunner {
  register(name: string, handler: JobHandler, opts?: RegisterOptions): void;
  /** Enqueue inside the caller's transaction (transactional outbox semantics). */
  enqueue(tx: Pick<pg.PoolClient, "query">, name: string, payload: JobPayload, opts?: EnqueueOptions): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  /**
   * Run a registered job on a cron schedule (UTC, 5 fields), e.g. the daily retention fan-out.
   * The handler gets the payload {tenantId: "*"}; it fans out per tenant with enqueue(). Register before start.
   */
  schedule?(name: string, cron: string): void;
}

const ID_VALUE = /^[A-Za-z0-9._:-]{1,128}$/;
function assertIdsOnly(p: JobPayload) {
  for (const [k, v] of Object.entries(p)) {
    if (typeof v !== "string" || !ID_VALUE.test(v))
      throw new Error(`job payload field ${k} must be an id (no PII in job tables)`);
  }
}

export interface GraphileOptions {
  /** connects as leadfair_jobs (owner of the graphile_worker schema); handlers use their own app pool */
  pool: pg.Pool;
  /** task-name prefix; isolates parallel test runs sharing one database */
  namespace?: string;
  concurrency?: number;
  /** concurrency per named pool (pools not listed get `concurrency`) */
  pools?: Record<string, number>;
  pollInterval?: number;
  defaultMaxAttempts?: number;
  log?: (level: string, msg: string, meta?: Record<string, unknown>) => void;
}

export class GraphileJobRunner implements JobRunner {
  private handlers = new Map<string, { h: JobHandler; pool: string; cron?: string }>();
  private runners: Runner[] = [];
  private started = false;
  private o: Required<Omit<GraphileOptions, "log" | "pools">> & Pick<GraphileOptions, "log" | "pools">;
  constructor(o: GraphileOptions) {
    if (!/^[a-z0-9]+$/.test(o.namespace ?? "lf")) throw new Error("namespace must be [a-z0-9]+");
    this.o = { namespace: "lf", concurrency: 4, pollInterval: 1000, defaultMaxAttempts: 6, ...o };
  }
  private id(name: string) {
    return `${this.o.namespace}.${name}`;
  }
  register(name: string, handler: JobHandler, opts: RegisterOptions = {}) {
    if (this.started) throw new Error("register before start");
    if (opts.pool !== undefined && !/^[a-z0-9]+$/.test(opts.pool)) throw new Error("pool must be [a-z0-9]+");
    this.handlers.set(name, { h: handler, pool: opts.pool ?? "default", ...(opts.cron ? { cron: opts.cron } : {}) });
  }
  /** pool of a registered job (tests, ops) */
  poolOf(name: string): string | undefined {
    return this.handlers.get(name)?.pool;
  }
  /** registered recurring jobs: [name, cron pattern] */
  schedules(): [string, string][] {
    return [...this.handlers].filter(([, v]) => v.cron).map(([k, v]) => [k, v.cron!]);
  }
  /**
   * Entry point for a recurring job of an already registered handler (same mechanism as
   * register(..., { cron })): the handler runs in its own pool with payload {tenantId: "*"}.
   */
  schedule(name: string, cron: string) {
    if (this.started) throw new Error("schedule before start");
    const entry = this.handlers.get(name);
    if (!entry) throw new Error(`schedule: ${name} is not registered`);
    if (!/^([0-9*,/-]+ ){4}[0-9*,/-]+$/.test(cron)) throw new Error(`schedule: bad cron pattern ${cron}`);
    entry.cron = cron;
  }
  async enqueue(tx: Pick<pg.PoolClient, "query">, name: string, payload: JobPayload, opts: EnqueueOptions = {}) {
    assertIdsOnly(payload);
    await tx.query("select graphile_worker.lc_add_job($1, $2::json, $3, $4, $5, $6)", [
      this.id(name),
      JSON.stringify(payload),
      opts.queue ? `${this.o.namespace}.${opts.queue}` : null,
      opts.runAt ?? null,
      opts.maxAttempts ?? this.o.defaultMaxAttempts,
      opts.jobKey ? `${this.o.namespace}.${opts.jobKey}` : null,
    ]);
  }
  async start() {
    this.started = true;
    const pools = new Map<
      string,
      { tasks: Record<string, Task>; cron: { task: string; match: string; identifier: string }[] }
    >();
    for (const [name, { h, pool, cron }] of this.handlers) {
      const p = pools.get(pool) ?? { tasks: {}, cron: [] };
      pools.set(pool, p);
      p.tasks[this.id(name)] = async (payload, helpers) => {
        const job = helpers.job;
        const { _cron, ...rest } = (payload ?? {}) as Record<string, unknown>;
        void _cron;
        await h(rest as JobPayload, {
          attempt: job.attempts,
          maxAttempts: job.max_attempts,
          jobId: String(job.id),
          lastAttempt: job.attempts >= job.max_attempts,
        });
      };
      if (cron) p.cron.push({ task: this.id(name), match: cron, identifier: this.id(name) });
    }
    const log = this.o.log;
    for (const [pool, p] of pools) {
      this.runners.push(
        await run({
          pgPool: this.o.pool,
          taskList: p.tasks,
          // graphile only fetches jobs of the tasks it knows: one runner per pool = separate slots
          concurrency: this.o.pools?.[pool] ?? this.o.concurrency,
          pollInterval: this.o.pollInterval,
          noHandleSignals: true,
          parsedCronItems: parseCronItems(p.cron.map((c) => ({ ...c, payload: { tenantId: "*" } }))),
          logger: log ? makeLogger(log) : undefined,
        }),
      );
    }
  }
  async stop() {
    const rs = this.runners;
    this.runners = [];
    await Promise.all(rs.map((r) => r.stop()));
    this.started = false;
  }
}

import { Logger } from "graphile-worker";
function makeLogger(log: NonNullable<GraphileOptions["log"]>) {
  return new Logger(() => (level, message, meta) => {
    if (level === "debug") return;
    log(level, `graphile-worker: ${message}`, meta as Record<string, unknown> | undefined);
  });
}
