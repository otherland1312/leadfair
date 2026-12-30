// @relation(REQ-NF-050, scope=file)
// SPEC-16 audit log: append-only, hash-chained per tenant.
//   hash_n = sha256(prev_hash || "\n" || canonical(row_n without hash))
// The chain head (seq, hash) lives in audit_head and is row-locked while appending, so appends
// of one tenant serialise and the chain has no forks. The verifier recomputes every hash and also
// detects deleted rows (seq gaps) and a truncated tail (head mismatch).
import type pg from "pg";
import { canonical, sha256hex } from "./canonical.ts";

export type Actor =
  { type: "user"; id: string; onBehalfOf?: string } | { type: "apikey"; id: string } | { type: "system"; id: string };

export const GENESIS = "0".repeat(64);

export interface AuditInput {
  tenantId: string;
  actor: Actor;
  action: string;
  entity: string;
  entityId: string;
  diff: Record<string, unknown>;
  requestId: string | null;
  runId: string | null;
}

export interface AuditRow extends AuditInput {
  seq: number;
  ts: string;
  prevHash: string;
  hash: string;
}

export function hashRow(r: Omit<AuditRow, "hash">): string {
  const body = {
    tenantId: r.tenantId,
    seq: r.seq,
    ts: r.ts,
    actor: r.actor,
    action: r.action,
    entity: r.entity,
    entityId: r.entityId,
    diff: r.diff,
    requestId: r.requestId,
    runId: r.runId,
  };
  return sha256hex(`${r.prevHash}\n${canonical(body)}`);
}

export async function appendAudit(c: Pick<pg.PoolClient, "query">, a: AuditInput): Promise<AuditRow> {
  await c.query("insert into audit_head (tenant_id, seq, hash) values ($1, 0, $2) on conflict (tenant_id) do nothing", [
    a.tenantId,
    GENESIS,
  ]);
  const head = (
    await c.query<{ seq: string; hash: string }>("select seq, hash from audit_head where tenant_id = $1 for update", [
      a.tenantId,
    ])
  ).rows[0];
  if (!head) throw new Error("audit head not visible (tenant context missing?)");
  const row: Omit<AuditRow, "hash"> = {
    ...a,
    diff: JSON.parse(JSON.stringify(a.diff)),
    seq: Number(head.seq) + 1,
    ts: new Date().toISOString(),
    prevHash: head.hash,
  };
  const hash = hashRow(row);
  await c.query(
    `insert into audit_log (tenant_id, seq, ts, actor, action, entity, entity_id, diff, request_id, run_id, prev_hash, hash)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.tenantId,
      row.seq,
      row.ts,
      row.actor,
      row.action,
      row.entity,
      row.entityId,
      row.diff,
      row.requestId,
      row.runId,
      row.prevHash,
      hash,
    ],
  );
  await c.query("update audit_head set seq = $2, hash = $3 where tenant_id = $1", [a.tenantId, row.seq, hash]);
  return { ...row, hash };
}

export function fromDb(r: any): AuditRow {
  return {
    tenantId: r.tenant_id,
    seq: Number(r.seq),
    ts: new Date(r.ts).toISOString(),
    actor: r.actor,
    action: r.action,
    entity: r.entity,
    entityId: r.entity_id,
    diff: r.diff,
    requestId: r.request_id,
    runId: r.run_id,
    prevHash: r.prev_hash,
    hash: r.hash,
  };
}

export type VerifyResult =
  { ok: true; count: number; head: string } | { ok: false; count: number; brokenAt: number; reason: string };

/** Pure verifier over rows in seq order plus the stored head. */
export function verifyChain(rows: AuditRow[], head: { seq: number; hash: string } | null): VerifyResult {
  let prev = GENESIS;
  let expectSeq = 1;
  for (const r of rows) {
    if (r.seq !== expectSeq)
      return {
        ok: false,
        count: rows.length,
        brokenAt: expectSeq,
        reason: `missing entry ${expectSeq} (next is ${r.seq})`,
      };
    if (r.prevHash !== prev)
      return {
        ok: false,
        count: rows.length,
        brokenAt: r.seq,
        reason: "prev_hash does not link to the previous entry",
      };
    if (hashRow(r) !== r.hash)
      return { ok: false, count: rows.length, brokenAt: r.seq, reason: "entry content does not match its hash" };
    prev = r.hash;
    expectSeq++;
  }
  const last = rows.length;
  if ((head?.seq ?? 0) !== last || (head?.hash ?? GENESIS) !== prev) {
    return {
      ok: false,
      count: rows.length,
      brokenAt: last + 1,
      reason: "chain head does not match the last entry (tail removed?)",
    };
  }
  return { ok: true, count: rows.length, head: prev };
}

/** Reads the tenant's chain (inside a tenant-scoped transaction) and verifies it. */
export async function verifyTenantChain(q: Pick<pg.PoolClient, "query">, tenantId: string): Promise<VerifyResult> {
  const rows = (await q.query("select * from audit_log where tenant_id = $1 order by seq", [tenantId])).rows.map(
    fromDb,
  );
  const h = (
    await q.query<{ seq: string; hash: string }>("select seq, hash from audit_head where tenant_id = $1", [tenantId])
  ).rows[0];
  return verifyChain(rows, h ? { seq: Number(h.seq), hash: h.hash } : null);
}
