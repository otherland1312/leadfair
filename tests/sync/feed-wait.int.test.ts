// @relation(US-203-AC2, scope=file)
// An upload answers only once the sync database (what PowerSync replicates from) holds its rows, so the
// write checkpoint the phone asks for next contains them. Before, a lagging feed let PowerSync apply a checkpoint
// without the just-uploaded lead and the phone deleted it (the capture lost its OCR text and card
// files; reproducible on an emulator with the feed paused). Needs the real feed (setupSyncDb); skipped without it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { requireEnv, syncDbName, syncDbReady, withDatabase } from "@leadfair/db";
import { harness, TEST_DB, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";

let h: Harness;
let ws: Awaited<ReturnType<Harness["workspace"]>>;
let mirror: pg.Client | null = null;
const feed = `${syncDbName(TEST_DB)}_feed`;

before(async () => {
  h = await harness();
  ws = await h.workspace("FeedWait");
  const admin = requireEnv("DATABASE_ADMIN_URL");
  if (await syncDbReady(admin, TEST_DB).catch(() => false)) {
    mirror = new pg.Client({
      connectionString: withDatabase(admin, syncDbName(TEST_DB)),
      application_name: "lct:feed-wait",
    });
    await mirror.connect();
  }
});
after(async () => {
  await mirror?.query(`alter subscription "${feed}" enable`).catch(() => {});
  await mirror?.end();
  await h?.stop();
});

// @relation(US-203-AC2, scope=range_start)
test(
  "an upload answers once the sync database holds the new lead (feed paused for 600 ms)",
  { skip: !process.env.LEADFAIR_SYNC_FEED_PASSWORD && "no sync feed" },
  async (t) => {
    if (!mirror) return t.skip("no sync database");
    const d = new TestDevice();
    const create = d.create(ws.eventId, { source: "card", contact: { firstName: "Feed", lastName: "Wait" } });
    await mirror.query(`alter subscription "${feed}" disable`);
    const resume = setTimeout(() => void mirror!.query(`alter subscription "${feed}" enable`), 600);
    const t0 = Date.now();
    try {
      const r = await d.send(h, ws.deviceKey, [create]);
      const took = Date.now() - t0;
      assert.equal(r.json.applied.length, 1, r.text);
      const there = (await mirror.query("select count(*)::int as n from sync.lead_v where id = $1", [create.id]))
        .rows[0].n;
      assert.equal(there, 1, `the sync database has the lead when the upload answers (answered after ${took} ms)`);
      assert.ok(took >= 500, `the upload waited for the feed (${took} ms)`);
    } finally {
      clearTimeout(resume);
      await mirror.query(`alter subscription "${feed}" enable`);
    }
  },
);
// @relation(US-203-AC2, scope=range_end)

// @relation(US-203-AC2, scope=range_start)
// with asynchronous commit (the self-hosted CI Postgres runs synchronous_commit=off, a production server may set it
// per role or transaction) pg_current_wal_lsn() — the WAL *write* position — can still be behind the commit record of
// the transaction that just returned. The wait then compared the feed against a position before the upload, answered at
// once ("answered after 60 ms" with the feed paused) and the phone took a write checkpoint
// without its lead (the lead was gone for 5-7 s on a CI emulator). The wait must use the WAL
// insert position, which is past every committed record.
test(
  "the feed wait holds an asynchronously committed change until the feed has it (feed paused)",
  { skip: !process.env.LEADFAIR_SYNC_FEED_PASSWORD && "no sync feed" },
  async (t) => {
    if (!mirror) return t.skip("no sync database");
    const { waitForSyncFeed } = await import("../../apps/api/src/sync/feed-wait.ts");
    const sys = { tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } };
    for (let i = 0; i < 5; i++) {
      await mirror.query(`alter subscription "${feed}" disable`);
      try {
        const booth = `A5-${Date.now()}-${i}`;
        await h.db.command(sys, async (tx) => {
          await tx.q("set local synchronous_commit = off");
          await tx.q("update event set name = $3, updated_at = now() where tenant_id = $1 and id = $2", [
            ws.tenantId,
            ws.eventId,
            booth,
          ]);
        });
        const r = await waitForSyncFeed(h.db, ws.tenantId, 300);
        const there = (
          await mirror.query("select count(*)::int as n from sync.event_v where id = $1 and name = $2", [
            ws.eventId,
            booth,
          ])
        ).rows[0].n;
        assert.ok(
          r === "timeout" || there === 1,
          `round ${i}: the wait answered "${r}" while the sync database lacks the change`,
        );
      } finally {
        await mirror.query(`alter subscription "${feed}" enable`);
      }
    }
  },
);
// @relation(US-203-AC2, scope=range_end)
