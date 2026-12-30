// Record/replay/mock extraction modes are refused in production (they write visitor data to disk or
// serve canned data to real tenants). The master key is required in every mode (keys.test.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeExtractor } from "./runtime.ts";

// @relation(REQ-NF-041, scope=range_start)
test("LLM_MODE record/replay/mock are refused when NODE_ENV=production", () => {
  const prev = { ...process.env };
  try {
    process.env.NODE_ENV = "production";
    for (const mode of ["record", "replay", "mock"]) {
      process.env.LLM_MODE = mode;
      assert.throws(() => makeExtractor({} as never), /refused in production/, mode);
    }
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k];
    Object.assign(process.env, prev);
  }
});
// @relation(REQ-NF-041, scope=range_end)

// the tenant LLM budget cache does not let a burst pass the limit
test("PgBudgetGuard: cached far from the limit, read on every check from 80 %; recorded spend counts at once in every guard", async () => {
  const { PgBudgetGuard, noteBudgetSpend } = await import("./runtime.ts");
  let spent = 10;
  let reads = 0;
  const db = {
    read: async (_t: string, fn: (q: unknown) => unknown) =>
      fn({ query: async () => (reads++, { rows: [{ spent, lim: 100 }] }) }),
  } as never;
  const tenant = `t-${Math.random()}`;
  const a = new PgBudgetGuard(db);
  const b = new PgBudgetGuard(db);
  await a.check(tenant);
  await b.check(tenant);
  assert.equal(reads, 1, "far from the limit: one read, shared by both guards");
  // the recorder notes 75 USD of calls: 85 % now, so the next checks read fresh
  noteBudgetSpend(tenant, 75);
  spent = 85;
  await a.check(tenant);
  await b.check(tenant);
  assert.equal(reads, 3, "from 80 % every check reads");
  spent = 100;
  await assert.rejects(a.check(tenant), /budget/);
  await assert.rejects(b.check(tenant), /budget/);
});
