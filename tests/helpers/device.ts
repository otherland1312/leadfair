// A simulated capture app for integration tests: the real capture-core (repository, uploader,
// quick scan) on node:sqlite, talking HTTP to the real API (in-process Hono) and receiving its
// download through the real sync-rule queries (what PowerSync would deliver for its token).
import { randomBytes } from "node:crypto";
import type pg from "pg";
import { HttpError, LeadRepo, TABLES, Uploader, openDevice, type Device, type SyncApi } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../packages/capture-core/src/testing/sqlite.ts";
import { DEVICE_TABLES, deviceTables, type Clock } from "@leadfair/sync-core";
import type { Harness } from "./harness.ts";
import { decodeClaims, syncedRows } from "./sync-rules.ts";

export function httpSyncApi(h: Harness, token: string, net: { online: boolean } = { online: true }): SyncApi {
  return {
    async postMutations(batch) {
      if (!net.online) throw new Error("network unreachable (airplane mode)");
      const r = await h.call("POST", "/api/sync/mutations", { token, body: batch });
      if (r.status !== 200) throw new HttpError(r.status, r.json?.error ?? r.text);
      return r.json;
    },
  };
}

export interface SimApp {
  db: SqliteLocalDb;
  device: Device;
  repo: LeadRepo;
  uploader: Uploader;
  net: { online: boolean };
  /** download: evaluate the sync rules for this login's token and apply them like PowerSync */
  download(): Promise<boolean>;
  close(): void;
}

export async function simApp(
  h: Harness,
  token: string,
  syncDb: Pick<pg.Client, "query">,
  o: { path?: string; clock?: Clock } = {},
): Promise<SimApp> {
  // the same table set as the app's PowerSync schema (apps/mobile/src/powersync/schema.ts)
  const db = new SqliteLocalDb(o.path, deviceTables(TABLES) as typeof TABLES);
  const device = await openDevice(db, {
    clock: o.clock ?? { now: () => Date.now() },
    random: (n) => new Uint8Array(randomBytes(n)),
  });
  const net = { online: true };
  const uploader = new Uploader(device, httpSyncApi(h, token, net), { appVersion: "sim" });
  return {
    db,
    device,
    repo: new LeadRepo(device),
    uploader,
    net,
    async download() {
      if (!net.online) return false;
      const tok = await h.call("GET", `/api/sync/token?device=${device.id}`, { token });
      if (tok.status !== 200) throw new HttpError(tok.status, tok.text);
      const rows = await syncedRows(syncDb, decodeClaims(tok.json.token));
      const asText = (r: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(r).map(([k, v]) => [
            k,
            v === null || v === undefined
              ? null
              : typeof v === "object" && !(v instanceof Date)
                ? JSON.stringify(v)
                : v instanceof Date
                  ? v.toISOString()
                  : v,
          ]),
        );
      // every device table of the contract (team_conversations, note_entries, consent_texts too)
      let ok = true;
      for (const t of DEVICE_TABLES)
        ok = db.applyCheckpoint(t.name, [...(rows.get(t.name)?.values() ?? [])].map(asText)) && ok;
      return ok;
    },
    close: () => db.close(),
  };
}
