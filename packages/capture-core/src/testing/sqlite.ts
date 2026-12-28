// Test double of the device database: node:sqlite with the same semantics the app relies on from
// PowerSync (not a PowerSync emulator in general, only these three behaviours):
//   1. writes to an upload table are captured in an ordered queue (ps_crud) by triggers:
//      INSERT -> PUT with all columns, UPDATE -> PATCH with the changed columns only;
//   2. getCrudBatch(limit) returns the oldest entries; complete() removes exactly those;
//   3. a downloaded server checkpoint is applied only when the upload queue is empty
//      (otherwise local changes would be overwritten before the server has them).
// Not exported from the package index: tests and the chaos harness import it directly.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { CrudBatch, CrudEntry, LocalDb, LocalTx, PendingSource } from "../localdb.ts";
import { TABLES, type TableDef } from "../schema.ts";

export class SqliteLocalDb implements LocalDb, PendingSource {
  readonly sql: DatabaseSync;
  private chain: Promise<unknown> = Promise.resolve();
  private inTx = false;

  constructor(path = ":memory:", tables: TableDef[] = TABLES) {
    this.sql = new DatabaseSync(path);
    this.sql.exec("PRAGMA journal_mode = WAL");
    this.sql.exec("CREATE TABLE IF NOT EXISTS ps_crud (id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS ps_applying (x INTEGER)");
    for (const t of tables) {
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS ${t.name} (id TEXT PRIMARY KEY NOT NULL, ${t.columns.map((c) => `${c.name} ${c.type === "integer" ? "INTEGER" : "TEXT"}`).join(", ")})`,
      );
      if (t.uploads) this.installCrudTriggers(t);
    }
  }

  private installCrudTriggers(t: TableDef) {
    const all = t.columns.map((c) => `'${c.name}', NEW.${c.name}`).join(", ");
    const removeUnchanged = t.columns
      .map((c) => `CASE WHEN NEW.${c.name} IS OLD.${c.name} THEN '$.${c.name}' ELSE '$.__none' END`)
      .join(", ");
    const guard = "WHEN NOT EXISTS (SELECT 1 FROM ps_applying)";
    this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.name}_crud_insert AFTER INSERT ON ${t.name} ${guard} BEGIN
      INSERT INTO ps_crud (data) VALUES (json_object('op', 'PUT', 'type', '${t.name}', 'id', NEW.id, 'data', json_object(${all})));
    END`);
    this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.name}_crud_update AFTER UPDATE ON ${t.name} ${guard} BEGIN
      INSERT INTO ps_crud (data) VALUES (json_object('op', 'PATCH', 'type', '${t.name}', 'id', NEW.id, 'data', json_remove(json_object(${all}), ${removeUnchanged})));
    END`);
    this.sql.exec(`CREATE TRIGGER IF NOT EXISTS ${t.name}_crud_delete AFTER DELETE ON ${t.name} ${guard} BEGIN
      INSERT INTO ps_crud (data) VALUES (json_object('op', 'DELETE', 'type', '${t.name}', 'id', OLD.id));
    END`);
  }

  // ---- LocalTx
  async execute(sql: string, params: unknown[] = []): Promise<unknown> {
    return this.sql.prepare(sql).run(...(params as SQLInputValue[]));
  }
  async getAll<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.sql.prepare(sql).all(...(params as SQLInputValue[])) as T[];
  }
  async getOptional<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return (this.sql.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
  }

  // ---- LocalDb
  writeTransaction<T>(fn: (tx: LocalTx) => Promise<T>): Promise<T> {
    const run = async () => {
      this.sql.exec("BEGIN IMMEDIATE");
      this.inTx = true;
      try {
        const out = await fn(this);
        this.sql.exec("COMMIT");
        return out;
      } catch (e) {
        this.sql.exec("ROLLBACK");
        throw e;
      } finally {
        this.inTx = false;
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  async getCrudBatch(limit = 100): Promise<CrudBatch | null> {
    const rows = this.sql.prepare("SELECT id, data FROM ps_crud ORDER BY id LIMIT ?").all(limit + 1) as {
      id: number;
      data: string;
    }[];
    if (!rows.length) return null;
    const haveMore = rows.length > limit;
    const take = rows.slice(0, limit);
    const crud: CrudEntry[] = take.map((r) => {
      const d = JSON.parse(r.data) as { op: CrudEntry["op"]; type: string; id: string; data?: Record<string, unknown> };
      return { clientId: r.id, op: d.op, table: d.type, id: d.id, ...(d.data ? { opData: d.data } : {}) };
    });
    const last = take[take.length - 1]!.id;
    return {
      crud,
      haveMore,
      complete: async () => {
        this.sql.prepare("DELETE FROM ps_crud WHERE id <= ?").run(last);
      },
    };
  }

  async pendingIds(table: string): Promise<Set<string>> {
    const rows = this.sql
      .prepare("SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = ?")
      .all(table) as { id: string }[];
    return new Set(rows.map((r) => r.id));
  }

  queueLength(): number {
    return (this.sql.prepare("SELECT count(*) AS n FROM ps_crud").get() as { n: number }).n;
  }

  /**
   * Apply a downloaded checkpoint (the full server state of `table` for this device's buckets).
   * Like PowerSync: refused while local writes are queued; rows missing from the checkpoint are
   * removed locally (they left the device's buckets, e.g. after a tombstone).
   */
  applyCheckpoint(table: string, rows: Record<string, unknown>[]): boolean {
    if (this.queueLength() > 0 || this.inTx) return false;
    this.sql.exec("BEGIN IMMEDIATE");
    try {
      this.sql.exec("INSERT INTO ps_applying VALUES (1)");
      const ids = new Set(rows.map((r) => String(r.id)));
      for (const r of this.sql.prepare(`SELECT id FROM ${table}`).all() as { id: string }[]) {
        if (!ids.has(r.id)) this.sql.prepare(`DELETE FROM ${table} WHERE id = ?`).run(r.id);
      }
      for (const r of rows) {
        const cols = Object.keys(r);
        this.sql
          .prepare(
            `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ON CONFLICT (id) DO UPDATE SET ${cols
              .filter((c) => c !== "id")
              .map((c) => `${c} = excluded.${c}`)
              .join(", ")}`,
          )
          .run(...(cols.map((c) => r[c] ?? null) as SQLInputValue[]));
      }
      // columns not in the checkpoint (local bookkeeping) are reset like a fresh download
      this.sql.exec(`UPDATE ${table} SET ${table === "leads" ? "edit_meta = NULL, card_image = NULL" : "id = id"}`);
      this.sql.exec("DELETE FROM ps_applying");
      this.sql.exec("COMMIT");
      return true;
    } catch (e) {
      this.sql.exec("ROLLBACK");
      throw e;
    }
  }

  close() {
    this.sql.close();
  }
}
