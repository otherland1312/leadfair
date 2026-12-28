// The local database seam. Its shape is the subset of the PowerSync database API the app uses, so
// the Expo app passes its PowerSyncDatabase straight in, and the tests pass a node:sqlite
// implementation with the same CRUD-capture semantics (src/testing/sqlite.ts).

export interface LocalTx {
  execute(sql: string, params?: unknown[]): Promise<unknown>;
  getAll<T>(sql: string, params?: unknown[]): Promise<T[]>;
  getOptional<T>(sql: string, params?: unknown[]): Promise<T | null>;
}

/** One queued local write (PowerSync CrudEntry). */
export interface CrudEntry {
  clientId: number;
  op: "PUT" | "PATCH" | "DELETE";
  table: string;
  id: string;
  opData?: Record<string, unknown>;
}

export interface CrudBatch {
  crud: CrudEntry[];
  haveMore: boolean;
  /** remove these entries from the upload queue (call only after the server accepted them) */
  complete(writeCheckpoint?: string): Promise<void>;
}

export interface LocalDb extends LocalTx {
  writeTransaction<T>(fn: (tx: LocalTx) => Promise<T>): Promise<T>;
  getCrudBatch(limit?: number): Promise<CrudBatch | null>;
}

/** Ids of rows with queued, not yet uploaded writes (drives the "On phone"/"Queued" pills). */
export interface PendingSource {
  pendingIds(table: string): Promise<Set<string>>;
}
