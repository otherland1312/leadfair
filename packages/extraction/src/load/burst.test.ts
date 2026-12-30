// @relation(REQ-NF-004, TST-052, REQ-NF-012, scope=file)
// Latency budget and queueing behaviour under the burst profile.
// Load-shape model in virtual time (see burst.ts): real pipeline, mocked LLM latency and quota.
// The latency/quota inputs are assumptions [A], so these tests pin the queueing logic, not the
// provider's real capacity; the real-provider latency comes from `pnpm eval:extraction --live`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateBurst, type BurstConfig } from "./burst.ts";

const base = { haikuMs: [700, 1500], sonnetMs: [2500, 4500], escalationRate: 0.15 } satisfies Partial<BurstConfig>;

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("normal load: first usable p95 <= 3 s, authoritative p95 <= 8 s, nothing queued", async () => {
  const r = await simulateBurst({
    ...base,
    ratePerSec: 5,
    durationSec: 60,
    quotaConcurrent: 200,
    syncMaxInFlight: 64,
    workers: 8,
  });
  assert.equal(r.completed, r.scans);
  assert.deepEqual(r.queued, {});
  assert.ok(r.firstUsableP95Ms <= 3000, `first usable p95 ${r.firstUsableP95Ms}`);
  assert.ok(r.authoritativeP95Ms <= 8000, `authoritative p95 ${r.authoritativeP95Ms}`);
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

// @relation(REQ-NF-004, TST-052, REQ-NF-012, scope=range_start)
test("MVP burst profile (100 scans/s for 5 min) with provisioned quota: authoritative p95 <= 30 s, no loss", async () => {
  const r = await simulateBurst({
    ...base,
    ratePerSec: 100,
    durationSec: 300,
    quotaConcurrent: 400,
    syncMaxInFlight: 300,
    workers: 64,
  });
  assert.equal(r.scans, 30_000);
  assert.equal(r.completed, r.scans, "every scan gets authoritative fields");
  assert.ok(r.firstUsableP95Ms <= 3000, `first usable p95 ${r.firstUsableP95Ms}`);
  assert.ok(r.authoritativeP95Ms <= 30_000, `authoritative p95 ${r.authoritativeP95Ms}`);
  assert.ok(r.apiResponseMaxMs <= 7500 + 100, `API never exceeds its total budget (${r.apiResponseMaxMs})`);
});
// @relation(REQ-NF-004, TST-052, REQ-NF-012, scope=range_end)

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("burst above the provider quota: API stays inside its budget, nothing is lost, and the model shows the 30 s target is missed", async () => {
  const r = await simulateBurst({
    ...base,
    ratePerSec: 100,
    durationSec: 300,
    quotaConcurrent: 120,
    syncMaxInFlight: 300,
    workers: 32,
  });
  assert.equal(r.completed, r.scans, "queued scans all complete eventually");
  assert.ok((r.queued.rate_limit ?? 0) > 0, "rate-limited scans are answered 202 queued");
  assert.ok(r.maxProviderInFlight <= 120);
  assert.ok(r.apiResponseMaxMs <= 7500 + 100, `API response max ${r.apiResponseMaxMs}`);
  // Sensitivity check: an under-provisioned quota must show up as a violation, not pass silently.
  assert.ok(r.authoritativeP95Ms > 30_000, `expected a visible violation, got p95 ${r.authoritativeP95Ms}`);
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("provider latency spike: the fast path times out at 2.5 s and queues instead of blocking", async () => {
  const r = await simulateBurst({
    ...base,
    haikuMs: [1800, 3500],
    ratePerSec: 20,
    durationSec: 30,
    quotaConcurrent: 400,
    syncMaxInFlight: 300,
    workers: 16,
  });
  assert.ok((r.queued.timeout ?? 0) > 0);
  assert.equal(r.completed, r.scans);
  assert.ok(
    r.firstUsableP95Ms <= 2500 + 50,
    `sync answers carry fields within the fast deadline (${r.firstUsableP95Ms})`,
  );
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

// @relation(REQ-NF-004, TST-052, scope=range_start)
test("admission gate: a saturated API process answers 202 at once and the backfill drains the queue", async () => {
  const r = await simulateBurst({
    ...base,
    ratePerSec: 100,
    durationSec: 20,
    quotaConcurrent: 400,
    syncMaxInFlight: 40,
    workers: 64,
  });
  assert.ok((r.queued.saturated ?? 0) > 0);
  assert.equal(r.completed, r.scans);
  assert.ok(r.maxQueueDepth > 0);
});
// @relation(REQ-NF-004, TST-052, scope=range_end)

test("load-shape model is deterministic (same seed, same report)", async () => {
  const cfg = {
    ...base,
    ratePerSec: 50,
    durationSec: 10,
    quotaConcurrent: 60,
    syncMaxInFlight: 100,
    workers: 8,
    seed: 42,
  } satisfies BurstConfig;
  assert.deepEqual(await simulateBurst(cfg), await simulateBurst(cfg));
});
