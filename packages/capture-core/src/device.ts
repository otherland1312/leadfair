// @relation(REQ-NF-047, scope=file)
// Device context: a stable device id, the HLC (state survives app restarts), and the clock offset
// measured against the server. Stored in the local-only `local_kv` table.
import { HlcSource, uuidv7, type Clock, type HlcState } from "@leadfair/sync-core";
import type { LocalDb, LocalTx } from "./localdb.ts";

export type RandomBytes = (n: number) => Uint8Array;

export async function kvGet(db: LocalTx, key: string): Promise<string | null> {
  const r = await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = ?", [key]);
  return r?.value ?? null;
}

export async function kvSet(db: LocalTx, key: string, value: string | null): Promise<void> {
  if (value === null) {
    await db.execute("DELETE FROM local_kv WHERE id = ?", [key]);
    return;
  }
  const exists = await db.getOptional<{ id: string }>("SELECT id FROM local_kv WHERE id = ?", [key]);
  if (exists) await db.execute("UPDATE local_kv SET value = ? WHERE id = ?", [value, key]);
  else await db.execute("INSERT INTO local_kv (id, value) VALUES (?, ?)", [key, value]);
}

export interface Device {
  readonly db: LocalDb;
  readonly id: string;
  readonly hlc: HlcSource;
  readonly clock: Clock;
  readonly random: RandomBytes;
  newId(): string;
  /** persist HLC state + offset (inside the caller's transaction when given) */
  persistClock(tx?: LocalTx): Promise<void>;
}

export async function openDevice(db: LocalDb, o: { clock: Clock; random: RandomBytes }): Promise<Device> {
  let id = await kvGet(db, "device_id");
  if (!id) {
    // 16 hex chars from a v7 uuid: unique per install, valid as an HLC node id
    id = `d${uuidv7(o.clock.now(), o.random).replace(/-/g, "").slice(-15)}`;
    await kvSet(db, "device_id", id);
  }
  const state = JSON.parse((await kvGet(db, "hlc")) ?? "null") as HlcState | null;
  const offset = Number((await kvGet(db, "clock_offset")) ?? 0);
  const hlc = new HlcSource(id, o.clock, state ?? undefined, Number.isFinite(offset) ? offset : 0);
  const deviceId = id;
  return {
    db,
    id: deviceId,
    hlc,
    clock: o.clock,
    random: o.random,
    newId: () => uuidv7(o.clock.now(), o.random),
    async persistClock(tx?: LocalTx) {
      const target = tx ?? db;
      await kvSet(target, "hlc", JSON.stringify(hlc.state()));
      await kvSet(target, "clock_offset", String(hlc.offset));
    },
  };
}
