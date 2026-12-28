// Adapter: PowerSync database -> the LocalDb seam of @leadfair/capture-core.
import type { AbstractPowerSyncDatabase } from "@powersync/react-native";
import type { CrudBatch, LocalDb, LocalTx, PendingSource } from "@leadfair/capture-core";

type Tx = Parameters<Parameters<AbstractPowerSyncDatabase["writeTransaction"]>[0]>[0];

function txOf(tx: Tx): LocalTx {
  return {
    execute: (sql, params) => tx.execute(sql, params as unknown[]),
    getAll: <T>(sql: string, params?: unknown[]) => tx.getAll<T>(sql, params),
    getOptional: <T>(sql: string, params?: unknown[]) => tx.getOptional<T>(sql, params),
  };
}

export function powersyncLocalDb(db: AbstractPowerSyncDatabase): LocalDb & PendingSource {
  return {
    execute: (sql, params) => db.execute(sql, params as unknown[]),
    getAll: <T>(sql: string, params?: unknown[]) => db.getAll<T>(sql, params),
    getOptional: <T>(sql: string, params?: unknown[]) => db.getOptional<T>(sql, params),
    writeTransaction: (fn) => db.writeTransaction((tx) => fn(txOf(tx))),
    async getCrudBatch(limit?: number): Promise<CrudBatch | null> {
      const b = await db.getCrudBatch(limit);
      if (!b) return null;
      return {
        crud: b.crud.map((e) => ({
          clientId: e.clientId,
          op: String(e.op) as "PUT" | "PATCH" | "DELETE",
          table: e.table,
          id: e.id,
          ...(e.opData ? { opData: e.opData } : {}),
        })),
        haveMore: b.haveMore,
        complete: (cp?: string) => b.complete(cp),
      };
    },
    async pendingIds(table: string) {
      // ps_crud is PowerSync's upload queue; each row holds {op, type, id, data} as JSON.
      const rows = await db.getAll<{ id: string }>(
        "SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = ?",
        [table],
      );
      return new Set(rows.map((r) => r.id));
    },
  };
}
