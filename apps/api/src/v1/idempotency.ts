// Idempotency-Key for POST (SPEC-17; draft-ietf-httpapi-idempotency-key-header). Scope: tenant +
// principal + operation + key. The record is written in the SAME transaction as the resource, so a
// committed create always has its key and a rolled-back one never does. A concurrent request with
// the same key blocks on the primary key until the first commits, then replays. Only ids are
// stored (no response bodies with personal data): a replay renders the resource as it is now.
//   same key + same request  -> replay (same status, `Idempotent-Replayed: true`)
//   same key + other request -> 422 idempotency_key_reused
// Records expire after 24 h.
import { createHash } from "node:crypto";
import type { Tx } from "@leadfair/db";
import { canonical } from "@leadfair/db";
import { z } from "zod";
import { problem } from "./problem.ts";

export const IdempotencyKey = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[\x21-\x7e]+$/, "printable ASCII without spaces");
export const IDEMPOTENCY_TTL_MS = 24 * 3600_000;

export interface IdemScope {
  principal: string;
  operation: string;
  key: string;
  requestHash: string;
}

export const requestHash = (body: unknown) =>
  createHash("sha256")
    .update(canonical(body ?? null))
    .digest("hex");

export type Claim = { kind: "new" } | { kind: "replay"; resourceId: string; status: number };

export async function claimIdempotency(tx: Tx, s: IdemScope): Promise<Claim> {
  const t = tx.ctx.tenantId;
  await tx.q(
    "delete from api_idempotency where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4 and expires_at < now()",
    [t, s.principal, s.operation, s.key],
  );
  if (Math.random() < 0.01) await tx.q("delete from api_idempotency where tenant_id = $1 and expires_at < now()", [t]);
  const ins = await tx.q(
    `insert into api_idempotency (tenant_id, principal, operation, idem_key, request_hash, expires_at)
     values ($1, $2, $3, $4, $5, now() + ($6 || ' milliseconds')::interval) on conflict do nothing returning idem_key`,
    [t, s.principal, s.operation, s.key, s.requestHash, String(IDEMPOTENCY_TTL_MS)],
  );
  if (ins.rowCount) return { kind: "new" };
  const row = (
    await tx.q(
      "select request_hash, resource_id, status_code from api_idempotency where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4",
      [t, s.principal, s.operation, s.key],
    )
  ).rows[0];
  if (!row) return problem(409, "idempotency_conflict", "a request with this Idempotency-Key is in progress; retry");
  if (row.request_hash !== s.requestHash)
    return problem(422, "idempotency_key_reused", "this Idempotency-Key was used for a different request");
  if (!row.resource_id)
    return problem(409, "idempotency_conflict", "a request with this Idempotency-Key is in progress; retry");
  return { kind: "replay", resourceId: row.resource_id as string, status: row.status_code as number };
}

export async function completeIdempotency(tx: Tx, s: IdemScope, resourceId: string, status: number) {
  await tx.q(
    "update api_idempotency set resource_id = $5, status_code = $6 where tenant_id = $1 and principal = $2 and operation = $3 and idem_key = $4",
    [tx.ctx.tenantId, s.principal, s.operation, s.key, resourceId, status],
  );
}
