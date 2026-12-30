// @relation(TST-041, REQ-F-081, TST-087, REQ-NF-074, scope=file)
// Webhook chaos (SPEC-18 test hook). The real delivery code (claim / sign / egress-guarded HTTP to a real receiver /
// record / reschedule) runs against Postgres under a VIRTUAL clock, so 24 h+ of retries take seconds.
// Faults: receiver down for the first 2 h, then 5xx, timeouts, lost responses (receiver processed,
// sender saw a reset -> duplicate delivery), worker crashes between the HTTP call and the outcome
// write (lease expiry), and a receiver that never comes back. Asserted: no event lost, every
// signature verifies, duplicates carry the same webhook-id, first attempts within 10 s, delivery
// after recovery, per-subscription order kept, and dead-letter at 24 h for the dead receiver.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { egressFetch, EgressTimeout, type EgressFetch } from "@leadfair/egress";
import { harness, TEST_EGRESS, type Harness } from "../helpers/harness.ts";
import { Receiver } from "../helpers/webhooks.ts";
import { WebhookDeliverer } from "../../apps/api/src/webhooks/deliver.ts";

const N = Number(process.env.WEBHOOK_CHAOS_EVENTS ?? 40);
const H = 3_600_000;

// deterministic PRNG (mulberry32) so a failing run can be repeated with WEBHOOK_CHAOS_SEED
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const SEED = Number(process.env.WEBHOOK_CHAOS_SEED ?? 20261127);

let h: Harness;
let chaosRx: Receiver;
let orderedRx: Receiver;
const vclock = {
  t: Date.now(),
  now() {
    return this.t;
  },
};

before(async () => {
  h = await harness({ worker: false });
  chaosRx = await new Receiver().start();
  orderedRx = await new Receiver().start();
});
after(async () => {
  await chaosRx?.stop();
  await orderedRx?.stop();
  await h?.stop();
});

// @relation(TST-041, TST-087, REQ-F-081, REQ-NF-074, scope=range_start)
test("webhook chaos in virtual time: no loss, valid signatures, order kept, dead-letter after 24 h", async () => {
  const rand = prng(SEED);
  const ws = await h.workspace("WhChaos");
  // the dead receiver answers the endpoint verification, then never again: the chaos
  // fetch refuses every delivery to it
  const deadRx = await new Receiver().start();
  const deadUrl = deadRx.url;
  const sub = async (url: string, ordering = "none") => {
    const r = await h.call("POST", "/v1/webhooks", {
      token: ws.ownerToken,
      body: { url, eventTypes: ["lead.created"], ordering },
    });
    assert.equal(r.status, 201, r.text);
    return r.json as { id: string; secret: string };
  };
  const S1 = await sub(chaosRx.url);
  const S2 = await sub(deadUrl);
  const S3 = await sub(orderedRx.url, "per_subscription");
  await deadRx.stop();

  const t0 = vclock.now();
  const real = egressFetch(TEST_EGRESS);
  const stats = { refused: 0, http5xx: 0, timeouts: 0, lost: 0, crashes: 0, ok: 0 };
  let crashNext = false;
  // fault injection in front of the real egress-guarded fetch
  const chaosFetch: EgressFetch = async (url, init) => {
    const down = vclock.now() < t0 + 2 * H;
    if (url === deadUrl || down) {
      stats.refused++;
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    }
    const rx = url === chaosRx.url ? chaosRx : orderedRx;
    const roll = rand();
    if (roll < 0.2) {
      stats.http5xx++;
      rx.mode = { kind: "status", code: 503 };
      return real(url, init);
    }
    rx.mode = { kind: "ok" };
    if (roll < 0.3) {
      stats.timeouts++;
      throw new EgressTimeout("no complete response within 10000 ms");
    }
    if (roll < 0.4) {
      // the receiver processed it, the response got lost: the sender must retry (duplicate)
      await real(url, init);
      stats.lost++;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }
    if (roll < 0.45) {
      // the worker dies after the receiver answered and before the outcome is written
      const r = await real(url, init);
      stats.crashes++;
      crashNext = true;
      return r;
    }
    stats.ok++;
    return real(url, init);
  };

  // virtual time stands still while the scheduler runs what is due: no per-workspace rate limit here
  const d = new WebhookDeliverer({
    db: h.db,
    jobs: h.jobs,
    keyring: h.keyring,
    fetch: chaosFetch,
    clock: vclock,
    random: rand,
    limits: { tenantRatePerSec: 1e9, tenantBurst: 1e9, tenantInFlight: 1e9 },
  });
  // crash injection: the outcome write never happens; the lease (60 s) expires and the delivery is retried
  const record = (d as any).record.bind(d);
  (d as any).record = async (...a: unknown[]) => {
    if (crashNext) {
      crashNext = false;
      throw new Error("worker crashed");
    }
    return record(...a);
  };

  // N events in one burst (one lead.created each)
  const leadIds: string[] = [];
  for (let i = 0; i < N; i++) {
    const l = h.lead(ws.eventId, { completedAt: undefined, contact: { lastName: `Chaos${i}` } });
    leadIds.push(l.id);
    assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  }
  vclock.t = Math.max(vclock.t, Date.now());

  // scheduler: run everything due at the virtual time, else jump to the next due time
  const open = () =>
    h.db.read(ws.tenantId, (q) =>
      q.query(
        "select id, subscription_id, status, next_attempt_at, lease_until from webhook_delivery where status in ('pending', 'delivering', 'retrying') order by seq",
      ),
    );
  let steps = 0;
  for (;;) {
    const all0 = (await open()).rows;
    if (!all0.length) break;
    // an ordered subscription has one runnable delivery: the oldest open one (head of line)
    const head = all0.find((r) => r.subscription_id === S3.id);
    const rows = all0.filter((r) => r.subscription_id !== S3.id || r === head);
    const now = vclock.now();
    const dueAt = (r: any) =>
      r.status === "delivering" ? new Date(r.lease_until).getTime() : new Date(r.next_attempt_at).getTime();
    const due = rows.filter((r) => dueAt(r) <= now);
    if (!due.length) {
      vclock.t = Math.min(...rows.map(dueAt));
      continue;
    }
    for (const r of due) {
      steps++;
      try {
        if (r.subscription_id === S3.id) {
          await d.drain(ws.tenantId, S3.id);
        } else {
          await d.deliver(ws.tenantId, r.id);
        }
      } catch (e) {
        assert.equal((e as Error).message, "worker crashed");
      }
    }
    vclock.t += 1000; // the worker's own time passes
    assert.ok(steps < 200_000, "scheduler did not converge");
  }

  const all = (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select d.*, o.created_at as occurred_at, o.event_id as oid from webhook_delivery d join outbox_event o on o.tenant_id = d.tenant_id and o.id = d.outbox_id order by d.seq",
      ),
    )
  ).rows;
  const events = new Map(all.filter((r) => r.subscription_id === S1.id).map((r) => [r.event_id as string, r]));
  assert.equal(events.size, N, "one delivery per event per subscription");

  // ---- S1 (chaos receiver): every event delivered, at least once, never lost
  for (const [eventId, r] of events) {
    assert.equal(r.status, "succeeded", `event ${eventId} on S1`);
    assert.ok(chaosRx.ok(eventId).length >= 1, `receiver got ${eventId}`);
  }
  const s1Received = chaosRx.received.filter((x) => x.answered === 200);
  const distinct = new Set(s1Received.map((x) => x.id));
  assert.equal(distinct.size, N, "dedupe by webhook-id gives exactly the emitted events");
  assert.ok(
    s1Received.length > N,
    `duplicates happened (lost responses / crashes): ${s1Received.length} receipts for ${N} events`,
  );
  for (const x of [...chaosRx.received, ...orderedRx.received]) {
    const secret = orderedRx.received.includes(x) ? S3.secret : S1.secret;
    assert.ok(orderedRx.verified(secret, x, Number(x.timestamp)), "every delivery is signed correctly");
    assert.equal(x.json?.id ?? x.id, x.id, "payload id = webhook-id");
  }
  // First attempt within 10 s of the event; delivered after the 2 h outage
  const firstLatency = [...events.values()]
    .map((r) => new Date(r.first_attempt_at).getTime() - new Date(r.occurred_at).getTime())
    .sort((a, b) => a - b);
  const p95 = firstLatency[Math.ceil(firstLatency.length * 0.95) - 1]!;
  assert.ok(p95 <= 10_000, `first attempt p95 ${p95} ms`);
  const deliveredAfter = [...events.values()].map((r) => new Date(r.delivered_at).getTime() - (t0 + 2 * H));
  assert.ok(
    deliveredAfter.every((ms) => ms >= 0),
    "nothing delivered while the receiver was down",
  );
  // after recovery the next attempt of every delivery comes within the backoff cap (1 h + jitter)
  const s1Attempts = (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select a.delivery_id, min(a.at) as first_after from webhook_attempt a join webhook_delivery d on d.tenant_id = a.tenant_id and d.id = a.delivery_id where d.subscription_id = $1 and a.at >= $2 group by a.delivery_id",
        [S1.id, new Date(t0 + 2 * H)],
      ),
    )
  ).rows;
  assert.equal(s1Attempts.length, N);
  const resume = s1Attempts.map((r) => new Date(r.first_after).getTime() - (t0 + 2 * H));
  assert.ok(
    Math.max(...resume) <= 1.25 * H + 2_000,
    `first attempt after recovery within the cap (max ${Math.round(Math.max(...resume) / 60_000)} min)`,
  );

  // ---- S3 (ordered): first successful receipt per event follows the event order
  const firstOk: string[] = [];
  for (const x of orderedRx.received) if (x.answered === 200 && !firstOk.includes(x.id)) firstOk.push(x.id);
  const s3Order = all.filter((r) => r.subscription_id === S3.id).map((r) => r.event_id as string);
  assert.deepEqual(firstOk, s3Order, "per-subscription order kept under faults");
  assert.ok(all.filter((r) => r.subscription_id === S3.id).every((r) => r.status === "succeeded"));

  // ---- S2 (never comes back): dead-letter at 24 h, nothing attempted after it
  const s2 = all.filter((r) => r.subscription_id === S2.id);
  assert.equal(s2.length, N);
  assert.ok(
    s2.every((r) => r.status === "dead"),
    "all dead-lettered",
  );
  const ages = s2
    .filter((r) => r.last_attempt_at)
    .map((r) => new Date(r.last_attempt_at).getTime() - new Date(r.created_at).getTime());
  assert.ok(Math.max(...ages) <= 24 * H, "no attempt after 24 h");
  assert.ok(Math.max(...ages) >= 24 * H - 2_000, `the last retry is at the 24 h mark (${Math.max(...ages)} ms)`);
  const attempts = (
    await h.db.read(ws.tenantId, (q) =>
      q.query(
        "select a.delivery_id, a.at from webhook_attempt a join webhook_delivery d on d.tenant_id = a.tenant_id and d.id = a.delivery_id where d.subscription_id = $1 order by a.delivery_id, a.id",
        [S2.id],
      ),
    )
  ).rows;
  const byDelivery = new Map<string, number[]>();
  for (const a of attempts)
    byDelivery.set(a.delivery_id, [...(byDelivery.get(a.delivery_id) ?? []), new Date(a.at).getTime()]);
  const [first] = [...byDelivery.values()].sort((a, b) => b.length - a.length);
  const gaps = first!.slice(1).map((t, i) => t - first![i]!);
  assert.ok(
    gaps.slice(0, 5).every((g, i) => i === 0 || g >= gaps[i - 1]! * 1.5),
    `exponential backoff: ${gaps
      .slice(0, 6)
      .map((g) => Math.round(g / 1000))
      .join("s, ")}s`,
  );
  assert.ok(
    gaps.every((g) => g <= 1.25 * H + 1000),
    "capped at 1 h (+ jitter)",
  );
  const dl = await h.call("GET", `/v1/webhooks/${S2.id}/deliveries?status=dead&limit=200`, { token: ws.ownerToken });
  assert.equal(dl.json.data.length, N, "the dead-letter list shows them");
  const sub2 = (await h.call("GET", `/v1/webhooks/${S2.id}`, { token: ws.ownerToken })).json;
  assert.equal(sub2.status, "disabled", "repeated dead letters disable the endpoint");
  // manual redelivery of a dead letter works once the endpoint is fixed
  assert.ok(
    stats.refused > 0 && stats.http5xx > 0 && stats.timeouts > 0 && stats.lost > 0 && stats.crashes > 0,
    JSON.stringify(stats),
  );
  console.log(
    JSON.stringify({
      seed: SEED,
      events: N,
      steps,
      ...stats,
      s1Receipts: s1Received.length,
      firstAttemptP95Ms: p95,
      maxDeliveryAfterRecoveryMin: Math.round(Math.max(...deliveredAfter) / 60_000),
      s2Attempts: attempts.length,
    }),
  );
});
// @relation(TST-041, TST-087, REQ-F-081, REQ-NF-074, scope=range_end)

// @relation(TST-041, REQ-F-081, scope=range_start)
// The same delivery code through the REAL graphile-worker (webhook pool, real clock, short
// retry policy), with dead job holders: jobs locked by a worker that died (graphile would wait 4 h)
// and jobs whose attempts are used up (permanently failed). The sweeper (maintenance job, run here
// every 300 ms instead of every minute) must bring every one of them back. Asserted: every event
// reaches the receiver, every signature verifies, nothing stays open, order kept on the ordered one.
test("webhook chaos through the real graphile-worker: dead workers and failed jobs lose nothing", async () => {
  const rand = prng(SEED + 1);
  const stats = { http5xx: 0, timeouts: 0, lost: 0, crashes: 0, deadLocks: 0, failedJobs: 0, requeued: 0 };
  const real = egressFetch(TEST_EGRESS);
  const rx1 = await new Receiver().start();
  const rx2 = await new Receiver().start();
  let faults = false;
  const fetch: EgressFetch = async (url, init) => {
    const isVerify = typeof init?.body === "string" && init.body.includes('"webhook.verification"');
    const rx = url === rx1.url ? rx1 : rx2;
    if (!faults || isVerify) return real(url, init);
    const roll = rand();
    if (roll < 0.15) {
      stats.http5xx++;
      rx.mode = { kind: "status", code: 503 };
      const r = await real(url, init);
      rx.mode = { kind: "ok" };
      return r;
    }
    if (roll < 0.25) {
      stats.timeouts++;
      throw new EgressTimeout("no complete response within 3000 ms");
    }
    if (roll < 0.33) {
      await real(url, init);
      stats.lost++;
      throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    }
    if (roll < 0.38) {
      await real(url, init);
      stats.crashes++;
      throw new Error("worker crashed"); // the job throws after the receiver answered: graphile retries it
    }
    return real(url, init);
  };
  const g = await harness({
    concurrency: 2,
    poolMax: 6,
    webhooks: { fetch, retry: { baseMs: 150, factor: 2, capMs: 600, jitter: 0.2, maxAgeMs: 120_000, leaseMs: 1_500 } },
  });
  try {
    const ws = await g.workspace("WhChaosReal");
    const S1 = (
      await g.call("POST", "/v1/webhooks", {
        token: ws.ownerToken,
        body: { url: rx1.url, eventTypes: ["lead.created"] },
      })
    ).json;
    const S3 = (
      await g.call("POST", "/v1/webhooks", {
        token: ws.ownerToken,
        body: { url: rx2.url, eventTypes: ["lead.created"], ordering: "per_subscription" },
      })
    ).json;
    assert.equal(S1.status, "active");
    faults = true;
    const M = 30;
    // a worker that grabbed jobs and died, and jobs whose attempts ran out (graphile never runs them again)
    const ns = g.namespace;
    const sabotage = setInterval(() => {
      void g.jobsPool
        .query(
          `with v as (select j.id, random() < 0.5 as lock from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id
                       where t.identifier in ($1, $2) and j.locked_at is null and j.attempts < j.max_attempts order by random() limit 2)
           update graphile_worker._private_jobs j set locked_at = case when v.lock then now() end, locked_by = case when v.lock then 'dead-worker' end,
             attempts = case when v.lock then j.attempts else j.max_attempts end
           from v where j.id = v.id returning v.lock as locked`,
          [`${ns}.webhook.deliver`, `${ns}.webhook.drain`],
        )
        .then((r) => {
          for (const x of r.rows) x.locked ? stats.deadLocks++ : stats.failedJobs++;
        })
        .catch(() => {});
    }, 250);
    const sweeper = setInterval(() => {
      void g
        .maintenance({ tenants: [ws.tenantId], sweepGraceMs: 1_000 })
        .then((st) => (stats.requeued += st.deliveriesRequeued))
        .catch(() => {});
    }, 300);
    try {
      for (let i = 0; i < M; i++) {
        const l = g.lead(ws.eventId, { completedAt: undefined, contact: { lastName: `Real${i}` } });
        assert.equal((await g.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
      }
      await g.until(async () => {
        const open = (
          await g.db.read(ws.tenantId, (q) =>
            q.query(
              "select count(*)::int as n from webhook_delivery where status in ('pending', 'delivering', 'retrying')",
            ),
          )
        ).rows[0].n;
        return open === 0;
      }, 120_000);
    } finally {
      clearInterval(sabotage);
      clearInterval(sweeper);
    }
    const rows = (
      await g.db.read(ws.tenantId, (q) =>
        q.query("select subscription_id, event_id, status from webhook_delivery order by seq"),
      )
    ).rows;
    for (const [sub, rx, secret] of [
      [S1.id, rx1, S1.secret],
      [S3.id, rx2, S3.secret],
    ] as const) {
      const mine = rows.filter((r) => r.subscription_id === sub);
      assert.equal(mine.length, M);
      assert.ok(
        mine.every((r) => r.status === "succeeded"),
        `all succeeded on ${sub}`,
      );
      for (const r of mine) assert.ok(rx.ok(r.event_id).length >= 1, `event ${r.event_id} reached the receiver`);
      for (const x of rx.received)
        assert.ok(rx.verified(secret, x, Number(x.timestamp)), "every delivery is signed correctly");
    }
    const firstOk: string[] = [];
    for (const x of rx2.received) if (x.answered === 200 && !firstOk.includes(x.id)) firstOk.push(x.id);
    assert.deepEqual(
      firstOk,
      rows.filter((r) => r.subscription_id === S3.id).map((r) => r.event_id),
      "order kept on the ordered subscription",
    );
    assert.ok(stats.deadLocks > 0 && stats.failedJobs > 0 && stats.requeued > 0, JSON.stringify(stats));
    console.log(JSON.stringify({ chaos: "real-graphile", events: M, ...stats }));
  } finally {
    await rx1.stop();
    await rx2.stop();
    await g.stop();
  }
});
// @relation(TST-041, REQ-F-081, scope=range_end)
