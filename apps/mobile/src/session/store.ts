// @relation(REQ-F-039, scope=file)
// The phone's encrypted local store: PowerSync over SQLCipher with a random key kept in the keystore,
// the device identity (id + HLC) on it, and the keystore entries of the session.
import * as SecureStore from "expo-secure-store";
import * as Crypto from "expo-crypto";
import { PowerSyncDatabase, type AbstractPowerSyncDatabase } from "@powersync/react-native";
import {
  LeadRepo,
  kvSet,
  openDevice,
  retryParked,
  type Device,
  type LocalDb,
  type PendingSource,
} from "@leadfair/capture-core";
import { systemClock } from "@leadfair/sync-core";
import { AppSchema } from "../powersync/schema";
import { powersyncLocalDb } from "../powersync/localdb";
import type { TokenVault } from "./queue";

export const KEY_DB = "leadfair.dbkey";
/** the signed-in person's session token (the capture flow reads it from here too) */
export const KEY_TOKEN = "leadfair.token";
export const KEY_BASE = "leadfair.api";
/** the workspace the phone session works in (sent as X-Tenant-Id) */
export const KEY_TENANT = "leadfair.tenant";

export type Core = { db: AbstractPowerSyncDatabase; local: LocalDb & PendingSource; device: Device; repo: LeadRepo };

const KEYSTORE = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };

// @relation(REQ-F-039, TST-023, scope=range_start)
/** Keystore-backed SQLCipher key, created on first start (inspection). */
async function databaseKey(): Promise<string> {
  let k = await SecureStore.getItemAsync(KEY_DB);
  if (!k) {
    k = Array.from(Crypto.getRandomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
    await SecureStore.setItemAsync(KEY_DB, k, KEYSTORE);
  }
  return k;
}
// @relation(REQ-F-039, TST-023, scope=range_end)

/** Keystore access for the tokens of people whose unsent leads are still queued on this phone. */
export const vault: TokenVault = {
  get: (k) => SecureStore.getItemAsync(k),
  set: (k, v) => SecureStore.setItemAsync(k, v, KEYSTORE),
  delete: (k) => SecureStore.deleteItemAsync(k),
};

export const storeToken = (tok: string) => SecureStore.setItemAsync(KEY_TOKEN, tok, KEYSTORE);

/**
 * Fixture builds only: PowerSync's own log and every lead that appears in or leaves the local table, with times,
 * to see in a device-test log when the sync client drops a lead it has just uploaded.
 */
const DIAG = process.env.EXPO_PUBLIC_EN1 === "1";
async function diagLeads(db: AbstractPowerSyncDatabase) {
  let prev = new Set<string>();
  try {
    for await (const _ of db.onChange({ tables: ["leads"], throttleMs: 30 })) {
      const ids = new Set((await db.getAll<{ id: string }>("SELECT id FROM leads")).map((r) => r.id));
      const crud = (await db.getAll<{ n: number }>("SELECT count(*) AS n FROM ps_crud"))[0]?.n ?? 0;
      for (const id of prev) if (!ids.has(id)) console.log(`LEADFAIR_DIAG ${Date.now()} gone ${id} crud=${crud}`);
      for (const id of ids) if (!prev.has(id)) console.log(`LEADFAIR_DIAG ${Date.now()} new ${id} crud=${crud}`);
      prev = ids;
    }
  } catch (e) {
    console.log(`LEADFAIR_DIAG stopped ${String(e)}`);
  }
}
const diagLogger = {
  log: (r: { level: number; message: string }) =>
    r.level >= 20 && console.log(`LEADFAIR_PS ${Date.now()} ${r.level} ${r.message}`),
};

const newDevice = (local: LocalDb & PendingSource) =>
  openDevice(local, { clock: systemClock, random: (n) => Crypto.getRandomBytes(n) });

/** Open the encrypted store and the device identity on it. */
export async function openStore(): Promise<Core> {
  const db = new PowerSyncDatabase({
    schema: AppSchema,
    database: { dbFilename: "leadfair.db", sqliteOptions: { encryptionKey: await databaseKey() } },
    ...(DIAG ? { logger: diagLogger } : {}),
  });
  await db.init();
  if (DIAG) void diagLeads(db);
  const local = powersyncLocalDb(db);
  const device = await newDevice(local);
  return { db, local, device, repo: new LeadRepo(device) };
}

/** A new device identity (id + HLC) on the same store: after a wipe or a change of login. */
export async function renewDevice(c: Core): Promise<Core> {
  await kvSet(c.local, "device_id", null);
  await kvSet(c.local, "hlc", null);
  const device = await newDevice(c.local);
  return { ...c, device, repo: new LeadRepo(device) };
}

/** Re-queue the changes the phone parked by itself for this reason (they never reached the server). */
export async function retryParkedHere(repo: LeadRepo, code: "network"): Promise<number> {
  const rows = await repo.device.db.getAll<{ lead_id: string }>(
    "SELECT DISTINCT lead_id FROM sync_issues WHERE code = ?",
    [code],
  );
  let n = 0;
  for (const r of rows) if (await retryParked(repo, r.lead_id)) n++;
  return n;
}
