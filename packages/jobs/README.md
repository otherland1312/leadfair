# @leadfair/jobs

Background jobs on Postgres with [graphile-worker](https://worker.graphile.org/). Server only.

- **Handlers** are idempotent: `(payload, ctx) => Promise<void>`, throw to retry. On the last attempt
  (`ctx.lastAttempt`) a handler records a terminal error instead of throwing.
- **Payloads carry ids only** (tenant, lead, trace), never personal data, because the job tables sit outside
  the tenant row-level security. `enqueue` refuses any value that does not look like an id.
- **Transactional enqueue:** `enqueue(tx, ...)` runs inside the caller's transaction, so a job exists exactly when
  the change that caused it was committed.
- **Pools:** each pool is its own runner with its own concurrency, so slow jobs of one kind (webhook deliveries to
  a hanging receiver) never take the slots of another (the CRM push).
- **Schedules:** `register(name, handler, { cron })` or `schedule(name, cron)`; the handler gets
  `{ tenantId: "*" }` and fans out per tenant.

Handlers know nothing about graphile-worker (`JobRunner` interface), so the runner can be replaced.

```ts
import { GraphileJobRunner } from "@leadfair/jobs";

const jobs = new GraphileJobRunner({ pool, pools: { webhooks: 8 } });
jobs.register("crm.push", async ({ tenantId, leadId }) => { /* ... */ });
await jobs.start();
// inside the transaction that stores the lead (client: a pg.PoolClient after BEGIN)
await jobs.enqueue(client, "crm.push", { tenantId, leadId }, { jobKey: `push:${leadId}` });
```

## Tests

`node --test 'src/**/*.test.ts'` (no database). The integration tests run real jobs against Postgres.
