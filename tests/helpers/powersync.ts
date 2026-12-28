// Live PowerSync helpers (tests/powersync/*.ps.test.ts).
//   freshPowerSync(): starts a PowerSync container from zero (new bucket-storage database, new
//     replication slot, the repo's config and sync rules, the image pinned in docker-compose.yml),
//     against the dev database, with the replication role exactly as the migrations leave it (no
//     grant widening). stop() removes the container, its slot and its storage database.
//     POWERSYNC_FRESH=0 uses the already running instance at POWERSYNC_URL instead.
//   stream(): reads the HTTP sync stream (NDJSON) the way the client SDK does, applying PUT/REMOVE
//     ops until the first checkpoint is complete.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { ROLE_PS_STORAGE, ROLE_SYNC, requireEnv, syncDbName, withDatabase } from "@leadfair/db";

const exec = promisify(execFile);
const ROOT = join(import.meta.dirname, "../..");

export type Rows = Map<string, Map<string, Record<string, unknown>>>;

export interface PowerSyncInstance {
  url: string;
  fresh: boolean;
  /** the replication slot this instance created (fresh instances only) */
  slot?: string;
  logs(): Promise<string>;
  stop(): Promise<void>;
}

const image = () => {
  const m = /image:\s*(journeyapps\/powersync-service:[\w.-]+)/.exec(
    readFileSync(join(ROOT, "docker-compose.yml"), "utf8"),
  );
  if (!m) throw new Error("powersync image not found in docker-compose.yml");
  return m[1]!;
};

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const live = (url: string) =>
  fetch(`${url}/probes/liveness`, { signal: AbortSignal.timeout(2_000) }).then(
    (r) => r.ok,
    () => false,
  );

/** Why live PowerSync tests cannot run here, or null. */
export async function powerSyncUnavailable(): Promise<string | null> {
  if (process.env.POWERSYNC_FRESH === "0") {
    const url = process.env.POWERSYNC_URL ?? "http://localhost:8792";
    return (await live(url)) ? null : `PowerSync not reachable at ${url}`;
  }
  for (const k of [
    "DATABASE_ADMIN_URL",
    "LEADFAIR_SYNC_PASSWORD",
    "LEADFAIR_PS_STORAGE_PASSWORD",
    "POWERSYNC_JWT_SECRET",
  ])
    if (!process.env[k]) return `${k} not set`;
  const ok = await exec("docker", ["version", "--format", "{{.Server.Version}}"]).then(
    () => true,
    () => false,
  );
  return ok ? null : "docker not available";
}

export async function freshPowerSync(dataDb: string): Promise<PowerSyncInstance> {
  if (process.env.POWERSYNC_FRESH === "0") {
    const url = process.env.POWERSYNC_URL ?? "http://localhost:8792";
    return { url, fresh: false, logs: async () => "", stop: async () => {} };
  }
  const tag = randomUUID().replace(/-/g, "").slice(0, 8);
  const storageDb = `${process.env.POWERSYNC_STORAGE_DB ?? "leadfair_powersync"}_t${tag}`;
  const name = `leadfair-psfresh-${tag}`;
  const adminUrl = requireEnv("DATABASE_ADMIN_URL");
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  // PowerSync replicates from the sync database of dataDb, as the source role
  const srcDb = syncDbName(dataDb);
  const data = new pg.Client({ connectionString: withDatabase(adminUrl, srcDb) });
  await data.connect();
  const slots = async () =>
    (
      await data.query<{ slot_name: string; active: boolean }>(
        "select slot_name, active from pg_replication_slots where database = current_database()",
      )
    ).rows;
  const before = new Set((await slots()).map((s) => s.slot_name));
  await admin.query(`create database "${storageDb}" owner ${ROLE_PS_STORAGE}`);
  await admin.query(`revoke connect on database "${storageDb}" from public`);
  const pgPort = process.env.PG_PORT ?? "55432";
  const port = await freePort();
  const inst: PowerSyncInstance = {
    url: `http://127.0.0.1:${port}`,
    fresh: true,
    logs: async () =>
      exec("docker", ["logs", name]).then(
        (r) => r.stdout + r.stderr,
        () => "",
      ),
    stop: async () => {
      try {
        await exec("docker", ["rm", "-f", name]).catch(() => {});
        // the slot outlives the container and would pin WAL: drop the one(s) this instance made
        const end = Date.now() + 15_000;
        for (;;) {
          const mine = (await slots()).filter((s) => !before.has(s.slot_name));
          if (!mine.length) break;
          for (const s of mine.filter((x) => !x.active))
            await data.query("select pg_drop_replication_slot($1)", [s.slot_name]).catch(() => {});
          if (Date.now() > end)
            throw new Error(`replication slot(s) still active: ${mine.map((s) => s.slot_name).join(", ")}`);
          await new Promise((r) => setTimeout(r, 300));
        }
        await admin.query(`drop database if exists "${storageDb}" with (force)`);
      } finally {
        await data.end();
        await admin.end();
      }
    },
  };
  try {
    // secrets go through the environment of the docker CLI (`-e NAME`), not the command line
    const env = {
      ...process.env,
      POWERSYNC_CONFIG_PATH: "/config/powersync.yaml",
      PS_DATA_SOURCE_URI: `postgres://${ROLE_SYNC}:${requireEnv("LEADFAIR_SYNC_PASSWORD")}@host.docker.internal:${pgPort}/${srcDb}`,
      PS_STORAGE_SOURCE_URI: `postgres://${ROLE_PS_STORAGE}:${requireEnv("LEADFAIR_PS_STORAGE_PASSWORD")}@host.docker.internal:${pgPort}/${storageDb}`,
      PS_JWT_SECRET_B64URL: requireEnv("POWERSYNC_JWT_SECRET"),
      PS_JWT_AUDIENCE: process.env.POWERSYNC_JWT_AUDIENCE ?? "leadfair-powersync",
      PS_PORT: "8080",
    };
    const passEnv = [
      "POWERSYNC_CONFIG_PATH",
      "PS_DATA_SOURCE_URI",
      "PS_STORAGE_SOURCE_URI",
      "PS_JWT_SECRET_B64URL",
      "PS_JWT_AUDIENCE",
      "PS_PORT",
    ].flatMap((k) => ["-e", k]);
    await exec(
      "docker",
      [
        "run",
        "-d",
        "--name",
        name,
        "--add-host",
        "host.docker.internal:host-gateway",
        "-p",
        `127.0.0.1:${port}:8080`,
        "-v",
        `${join(ROOT, "infra/powersync")}:/config:ro`,
        ...passEnv,
        image(),
        "start",
        "-r",
        "unified",
      ],
      { env },
    );
    const end = Date.now() + 90_000;
    while (!(await live(inst.url))) {
      if (Date.now() > end) throw new Error(`fresh PowerSync did not start:\n${(await inst.logs()).slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    const slotEnd = Date.now() + 30_000;
    for (;;) {
      const mine = (await slots()).filter((s) => !before.has(s.slot_name));
      if (mine.length) {
        inst.slot = mine[0]!.slot_name;
        break;
      }
      if (Date.now() > slotEnd)
        throw new Error(`fresh PowerSync made no replication slot:\n${(await inst.logs()).slice(-4000)}`);
      await new Promise((r) => setTimeout(r, 300));
    }
  } catch (e) {
    await inst.stop().catch(() => {});
    throw e;
  }
  return inst;
}

/** Open the sync stream, apply PUT/REMOVE ops until checkpoint_complete, return table -> id -> row. */
export async function stream(url: string, token: string): Promise<Rows> {
  const res = await fetch(`${url}/sync/stream`, {
    method: "POST",
    headers: { authorization: `Token ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ buckets: [], include_checksum: true, raw_data: true }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status !== 200)
    throw Object.assign(new Error(`stream ${res.status}: ${await res.text()}`), { status: res.status });
  // A row can sit in several buckets (and move between them, e.g. an event move): like the client
  // SDK, keep it per bucket and drop it only when no bucket holds it any more. Bucket data
  // arrives bucket by bucket, so a REMOVE from the old bucket can come after the PUT into the new.
  const perBucket = new Map<string, Map<string, Record<string, unknown>>>(); // table/id -> bucket -> row
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended before checkpoint_complete");
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.data) {
          for (const op of msg.data.data) {
            const key = `${op.object_type}/${op.object_id}`;
            if (!perBucket.has(key)) perBucket.set(key, new Map());
            if (op.op === "PUT") perBucket.get(key)!.set(msg.data.bucket, JSON.parse(op.data));
            if (op.op === "REMOVE") perBucket.get(key)!.delete(msg.data.bucket);
          }
        }
        if (msg.checkpoint_complete) {
          const rows: Rows = new Map();
          for (const [key, buckets] of perBucket) {
            const row = [...buckets.values()].at(-1);
            if (!row) continue;
            const [table, id] = [key.slice(0, key.indexOf("/")), key.slice(key.indexOf("/") + 1)];
            if (!rows.has(table)) rows.set(table, new Map());
            rows.get(table)!.set(id, row);
          }
          return rows;
        }
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end)
      throw new Error(`timed out waiting for PowerSync${last ? `: ${(last as Error).message}` : ""}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}
