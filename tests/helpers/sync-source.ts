// What PowerSync reads: the sync database `<test db>_sync`, as the PowerSync source role.
// It is fed asynchronously from the main database, so every query first waits until the sync
// database holds exactly the main database's projections (both read as admin, compared by hash):
// a download in a test then sees what PowerSync would see once replication caught up.
// Without a sync database (no wal_level = logical / feed password, e.g. CI) it reads the main
// database's projections as admin.
import pg from "pg";
import { ROLE_SYNC, requireEnv, syncDbName, syncDbReady, withDatabase } from "@leadfair/db";
import { TEST_DB } from "./harness.ts";

export interface SyncSource {
  query: pg.Client["query"];
  /** wait until the sync database matches the main database's projections */
  caughtUp(ms?: number): Promise<void>;
  /** "sync-db" = through the feed, as the source role; "main" = fallback */
  mode: "sync-db" | "main";
  end(): Promise<void>;
}

const HASH = `select (select coalesce(md5(string_agg(t::text, '|' order by t.tenant_id, t.id)), '') from sync.lead_v t) ||
                    (select coalesce(md5(string_agg(t::text, '|' order by t.tenant_id, t.id)), '') from sync.event_v t) as h`;

export async function openSyncSource(db = TEST_DB): Promise<SyncSource> {
  const adminUrl = requireEnv("DATABASE_ADMIN_URL");
  if (!process.env.LEADFAIR_SYNC_PASSWORD || !(await syncDbReady(adminUrl, db))) {
    const c = new pg.Client({ connectionString: withDatabase(adminUrl, db), application_name: "lct:sync-source" });
    await c.connect();
    return { query: c.query.bind(c) as pg.Client["query"], caughtUp: async () => {}, mode: "main", end: () => c.end() };
  }
  const main = new pg.Client({ connectionString: withDatabase(adminUrl, db), application_name: "lct:sync-source" });
  const mirror = new pg.Client({
    connectionString: withDatabase(adminUrl, syncDbName(db)),
    application_name: "lct:sync-source",
  });
  const u = new URL(withDatabase(requireEnv("DATABASE_URL"), syncDbName(db)));
  u.username = ROLE_SYNC;
  u.password = process.env.LEADFAIR_SYNC_PASSWORD!;
  const source = new pg.Client({ connectionString: u.toString(), application_name: "lct:sync-source" });
  await Promise.all([main.connect(), mirror.connect(), source.connect()]);
  const caughtUp = async (ms = 15_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const [a, b] = await Promise.all([main.query(HASH), mirror.query(HASH)]);
      if (a.rows[0].h === b.rows[0].h) return;
      if (Date.now() > end) throw new Error(`sync database ${syncDbName(db)} did not catch up within ${ms} ms`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const query = (async (...args: Parameters<pg.Client["query"]>) => {
    await caughtUp();
    return (source.query as (...a: unknown[]) => unknown)(...args);
  }) as unknown as pg.Client["query"];
  return {
    query,
    caughtUp,
    mode: "sync-db",
    end: async () => void (await Promise.all([main.end(), mirror.end(), source.end()])),
  };
}
