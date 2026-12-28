// Unit checks that need no database. Running jobs end to end is covered by the integration tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import type pg from "pg";
import { GraphileJobRunner } from "./index.ts";

const runner = () => new GraphileJobRunner({ pool: {} as pg.Pool, namespace: "t" });

test("job payloads carry ids only: a value that looks like personal data is refused before the insert", async () => {
  const calls: unknown[][] = [];
  const tx = { query: async (...a: unknown[]) => void calls.push(a) } as unknown as Pick<pg.PoolClient, "query">;
  const r = runner();
  await r.enqueue(tx, "crm.push", { tenantId: "t-1", leadId: "0b5c3f4e-1d2a-4c5b-9e8f-7a6b5c4d3e2f" });
  assert.equal(calls.length, 1);
  for (const bad of ["erika@example.com", "Erika Mustermann", "x".repeat(129)]) {
    await assert.rejects(r.enqueue(tx, "crm.push", { tenantId: "t-1", note: bad }), /must be an id/);
  }
  assert.equal(calls.length, 1);
});

test("handlers register into named pools; schedules need a registered handler and a 5-field cron", () => {
  const r = runner();
  r.register("crm.push", async () => {});
  r.register("webhook.deliver", async () => {}, { pool: "webhooks" });
  assert.equal(r.poolOf("crm.push"), "default");
  assert.equal(r.poolOf("webhook.deliver"), "webhooks");
  assert.throws(() => r.register("x", async () => {}, { pool: "Bad Pool" }), /pool must be/);
  r.schedule("crm.push", "0 3 * * *");
  assert.deepEqual(r.schedules(), [["crm.push", "0 3 * * *"]]);
  assert.throws(() => r.schedule("missing", "0 3 * * *"), /not registered/);
  assert.throws(() => r.schedule("crm.push", "every day"), /bad cron/);
});
