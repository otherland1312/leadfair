// @relation(US-203-AC2, scope=file)
// after an upload, wait (bounded) until the sync database has the change.
// PowerSync replicates from `<db>_sync`, which the main database feeds by logical replication. When the app's
// upload returns, the PowerSync client asks for a write checkpoint, which PowerSync takes at the sync database's
// current WAL position. If the feed has not applied the upload yet, that checkpoint lacks the new rows and the phone
// deletes its own just-uploaded lead until the next checkpoint (reproducible on an emulator with the feed paused:
// the capture flow lost the lead, its OCR text and its card files). So the upload answers once
// the feed's slot has confirmed the commit, at most `maxMs` (default 3 s, SYNC_FEED_WAIT_MS); no feed slot = no wait.
import type { Db } from "@leadfair/db";
import { log } from "../obs/log.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitForSyncFeed(
  db: Db,
  tenantId: string,
  maxMs = Number(process.env.SYNC_FEED_WAIT_MS ?? 3000),
): Promise<"none" | "caught_up" | "timeout"> {
  if (!(maxMs > 0)) return "none";
  const started = Date.now();
  // the commit of this request is behind the WAL *insert* position: wait until the feed confirmed that position.
  // not pg_current_wal_lsn() (the write position): with asynchronous commit (synchronous_commit=off, as on the
  // CI Postgres) the commit record that just returned may not be written yet, the write position is before it, the
  // check passed at once and the phone's write checkpoint lacked the upload
  const first = await db.read(
    tenantId,
    async (q) =>
      (
        await q.query<{ lsn: string; ok: boolean | null }>(
          "select pg_current_wal_insert_lsn()::text as lsn, (select confirmed_flush_lsn >= pg_current_wal_insert_lsn() from pg_replication_slots where slot_name = current_database() || '_sync_feed') as ok",
        )
      ).rows[0]!,
  );
  if (first.ok === null) return "none";
  if (first.ok) return "caught_up";
  for (;;) {
    await sleep(20);
    const ok = await db.read(
      tenantId,
      async (q) =>
        (
          await q.query<{ ok: boolean | null }>(
            "select confirmed_flush_lsn >= $1::pg_lsn as ok from pg_replication_slots where slot_name = current_database() || '_sync_feed'",
            [first.lsn],
          )
        ).rows[0]?.ok ?? null,
    );
    if (ok !== false) return ok === null ? "none" : "caught_up";
    if (Date.now() - started >= maxMs) {
      log("warn", "sync feed did not confirm the upload in time", { waitedMs: Date.now() - started, lsn: first.lsn });
      return "timeout";
    }
  }
}
