// Sync test helpers (tests/sync/*): the sync database read as the PowerSync source role, caught up over
// EVERY table of the feed (the shared helper tests/helpers/sync-source.ts compares lead_v + event_v only),
// members with roles, and note mutations as a device sends them.
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import pg from "pg";
import { ROLE_SYNC, requireEnv, syncDbName, syncDbReady, withDatabase } from "@leadfair/db";
import { noteCreate, noteDelete, noteEdit, noteVisibility, type Mutation } from "@leadfair/sync-core";
import { TEST_DB, type Harness } from "../helpers/harness.ts";
import { TestDevice } from "../helpers/sync.ts";

export interface ContractSource {
  query: pg.Client["query"];
  caughtUp(ms?: number): Promise<void>;
  mode: "sync-db" | "main";
  end(): Promise<void>;
}

const tablesSql =
  "select tablename::text as t from pg_publication_tables where pubname = 'sync_feed' and schemaname = 'sync' order by 1";

async function hashAll(c: pg.Client, tables: string[]): Promise<string> {
  const parts = tables.map(
    (t) => `(select coalesce(md5(string_agg(x::text, '|' order by x.tenant_id, x.id)), '') from sync.${t} x)`,
  );
  return (await c.query(`select ${parts.join(" || ")} as h`)).rows[0].h as string;
}

/** What PowerSync reads: `<db>_sync` as the source role, after the feed replicated every projection table. */
export async function openContractSource(db = TEST_DB): Promise<ContractSource> {
  const adminUrl = requireEnv("DATABASE_ADMIN_URL");
  const main = new pg.Client({ connectionString: withDatabase(adminUrl, db), application_name: "lct:sync-source" });
  await main.connect();
  const tables = (await main.query(tablesSql)).rows.map((r) => r.t as string);
  if (!process.env.LEADFAIR_SYNC_PASSWORD || !(await syncDbReady(adminUrl, db))) {
    return {
      query: main.query.bind(main) as pg.Client["query"],
      caughtUp: async () => {},
      mode: "main",
      end: () => main.end(),
    };
  }
  const mirror = new pg.Client({
    connectionString: withDatabase(adminUrl, syncDbName(db)),
    application_name: "lct:sync-source",
  });
  const u = new URL(withDatabase(requireEnv("DATABASE_URL"), syncDbName(db)));
  u.username = ROLE_SYNC;
  u.password = process.env.LEADFAIR_SYNC_PASSWORD!;
  const source = new pg.Client({ connectionString: u.toString(), application_name: "lct:sync-source" });
  await Promise.all([mirror.connect(), source.connect()]);
  const caughtUp = async (ms = 20_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const [a, b] = await Promise.all([hashAll(main, tables), hashAll(mirror, tables)]);
      if (a === b) return;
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

/** A member of the owner's workspace with a role and event scopes; returns its dev token and principal ref. */
export async function member(
  h: Harness,
  ownerToken: string,
  role: string,
  eventScopes: string[] | null,
  label = role,
): Promise<{ token: string; email: string; ref: string }> {
  const email = `${label.replace(/[^a-z0-9]/gi, "").toLowerCase()}-${randomUUID().slice(0, 8)}@team.test`;
  const r = await h.call("POST", "/api/members", { token: ownerToken, body: { email, role, eventScopes } });
  assert.equal(r.status, 201, r.text);
  const token = await h.login(email, false);
  const me = await h.call("GET", "/api/sync/capabilities", { token });
  assert.equal(me.status, 200, me.text);
  const userId = r.json.userId as string;
  return { token, email, ref: `user:${userId}` };
}

/** A device that also writes note entries, and waits out the per-login rate limit (429 + Retry-After) like the uploader. */
export class NoteDevice extends TestDevice {
  override async send(h: Harness, token: string, mutations: Mutation[]) {
    for (;;) {
      const r = await super.send(h, token, mutations);
      if (r.status !== 429) return r;
      await new Promise((res) => setTimeout(res, Number(r.json?.retryAfterMs ?? 200) + 10));
    }
  }
  note(leadId: string, body: string, o: { id?: string; createdAt?: string } = {}): Mutation {
    return noteCreate(this.hlc, { leadId, body, ...o });
  }
  noteEdit(id: string, body: string, base: string | null = null): Mutation {
    return noteEdit(this.hlc, id, body, base);
  }
  noteDelete(id: string): Mutation {
    return noteDelete(this.hlc, id);
  }
  noteShare(id: string, visibility: "team" | "owner" = "team"): Mutation {
    return noteVisibility(this.hlc, id, visibility);
  }
}
