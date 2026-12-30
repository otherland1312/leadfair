// @relation(TST-075, REQ-NF-050, scope=file)
// Hash chain verifies; every kind of tampering is detected (pure, no DB).
import { test } from "node:test";
import assert from "node:assert/strict";
import { GENESIS, hashRow, verifyChain, type AuditRow } from "./audit.ts";
import { canonical } from "./canonical.ts";

function chain(n: number): { rows: AuditRow[]; head: { seq: number; hash: string } } {
  const rows: AuditRow[] = [];
  let prev = GENESIS;
  for (let i = 1; i <= n; i++) {
    const base = {
      tenantId: "t",
      seq: i,
      ts: new Date(1_700_000_000_000 + i).toISOString(),
      actor: { type: "user" as const, id: "u" },
      action: "lead.captured",
      entity: "lead",
      entityId: `l${i}`,
      diff: { fields: ["contact"], n: i },
      requestId: null,
      runId: null,
      prevHash: prev,
    };
    const hash = hashRow(base);
    rows.push({ ...base, hash });
    prev = hash;
  }
  return { rows, head: { seq: n, hash: prev } };
}

// @relation(TST-075, REQ-NF-050, scope=range_start)
test("an intact chain verifies", () => {
  const { rows, head } = chain(5);
  assert.deepEqual(verifyChain(rows, head), { ok: true, count: 5, head: head.hash });
  assert.deepEqual(verifyChain([], null), { ok: true, count: 0, head: GENESIS });
});
// @relation(TST-075, REQ-NF-050, scope=range_end)

// @relation(TST-075, REQ-NF-050, scope=range_start)
test("tampering is detected: edited content, deleted entry, removed tail, reordering, re-hashed forgery", () => {
  const edit = chain(5);
  edit.rows[2] = { ...edit.rows[2]!, diff: { fields: ["owner"] } };
  assert.deepEqual(verifyChain(edit.rows, edit.head), {
    ok: false,
    count: 5,
    brokenAt: 3,
    reason: "entry content does not match its hash",
  });

  const del = chain(5);
  del.rows.splice(1, 1);
  assert.equal((verifyChain(del.rows, del.head) as any).brokenAt, 2);

  const tail = chain(5);
  tail.rows.pop();
  assert.match((verifyChain(tail.rows, tail.head) as any).reason, /head does not match/);

  const swap = chain(4);
  [swap.rows[1], swap.rows[2]] = [swap.rows[2]!, swap.rows[1]!];
  assert.equal(verifyChain(swap.rows, swap.head).ok, false);

  // Attacker edits row 3 and recomputes its hash: the link from row 4 breaks.
  const forge = chain(5);
  const r3 = { ...forge.rows[2]!, actor: { type: "system" as const, id: "x" } };
  forge.rows[2] = { ...r3, hash: hashRow(r3) };
  assert.deepEqual(verifyChain(forge.rows, forge.head), {
    ok: false,
    count: 5,
    brokenAt: 4,
    reason: "prev_hash does not link to the previous entry",
  });
});
// @relation(TST-075, REQ-NF-050, scope=range_end)

test("canonical JSON is key-order independent (jsonb reorders keys)", () => {
  assert.equal(
    canonical({ b: 1, a: { d: [1, { y: 2, x: 1 }], c: null } }),
    canonical({ a: { c: null, d: [1, { x: 1, y: 2 }] }, b: 1 }),
  );
  assert.equal(canonical({ a: undefined, b: 1 }), '{"b":1}');
});
