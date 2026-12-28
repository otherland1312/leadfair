// Booth signal outbox + dispatcher through real Postgres (RLS forced) and graphile-worker,
// with test channels. Contract: packages/domain/src/signal.ts.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { SignalInput } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { TestSignalChannel } from "../../apps/api/src/signals/channels.ts";
import { eraseLead } from "../../apps/api/src/privacy/erasure.ts";

let h: Harness;
type Ws = Awaited<ReturnType<Harness["workspace"]>>;
// "test" handles every kind; "teamsish" only the audience kinds (like the Teams channel)
const all = new TestSignalChannel();
const audience = new TestSignalChannel({ id: "teamsish", kinds: ["top_lead", "key_account"] });

before(async () => {
  h = await harness({
    signals: { channels: [all, audience], retry: { baseMs: 100, factor: 2, capMs: 400, jitter: 0, maxAttempts: 3 } },
  });
});
after(async () => {
  await h?.stop();
});

const sys = (ws: Ws) => ({ tenantId: ws.tenantId, actor: { type: "system" as const, id: "test" } });
const emit = (ws: Ws, i: SignalInput) => h.db.command(sys(ws), (tx) => h.signals.emit(tx, i));
const deliveries = (ws: Ws, signalId: string) =>
  h.db.read(
    ws.tenantId,
    async (q) =>
      (
        await q.query(
          "select channel, status, attempts, last_error from booth_signal_delivery where signal_id = $1 order by channel",
          [signalId],
        )
      ).rows,
  );
const settled = (ws: Ws, signalId: string, n: number) =>
  h.until(async () => {
    const r = await deliveries(ws, signalId);
    return r.length === n && r.every((d) => ["succeeded", "skipped", "dead"].includes(d.status)) ? r : null;
  }) as Promise<any[]>;
const of = (c: TestSignalChannel, signalId: string) => c.delivered.filter((d) => d.signal.id === signalId);
async function conversation(ws: Ws, company = `Müller ${randomUUID().slice(0, 4)} GmbH`) {
  const l = h.lead(ws.eventId, {
    contact: {
      firstName: "Max",
      lastName: "Geheim",
      email: `max-${randomUUID().slice(0, 6)}@muster.de`,
      phone: "+49 170 0000000",
      company,
    },
  });
  assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
  return { id: l.id as string, company };
}

describe("booth signal outbox and dispatcher", () => {
  test("emit is idempotent per dedupe key; fan-out per channel that handles the kind; one delivery each, pointer-only view", async () => {
    const ws = await h.workspace("SigA");
    const c = await conversation(ws);
    const me = randomUUID();
    const input: SignalInput = {
      kind: "handover",
      eventId: ws.eventId,
      leadId: c.id,
      sourceId: `ho-${randomUUID()}`,
      recipients: [me, me],
      actorUserId: randomUUID(),
      actorLabel: "Lisa Schmidt",
    };
    const a = await emit(ws, input);
    const b = await emit(ws, input);
    assert.equal(a.created, true);
    assert.deepEqual(b, { id: a.id, created: false }, "second emit with the same dedupe key is a no-op");
    const rows = await settled(ws, a.id, 1);
    assert.deepEqual(
      rows.map((r) => [r.channel, r.status, r.attempts]),
      [["test", "succeeded", 1]],
      "the audience-only channel gets no hand-over",
    );
    const [d] = of(all, a.id);
    assert.equal(of(all, a.id).length, 1);
    assert.deepEqual(d!.view, { company: c.company, actorFirstName: "Lisa" });
    assert.equal(d!.collapseKey, `handover:${input.sourceId}`);
    assert.deepEqual(d!.signal.recipients, [me], "recipients deduplicated");
    const text = JSON.stringify(d);
    for (const v of ["Geheim", "@muster.de", "+49 170"])
      assert.ok(!text.includes(v), `no visitor data (${v}) reaches a channel`);
    // a key-account signal reaches both channels; its per-day key collapses repeated arrivals
    const day = `key_account:acc-42:${ws.eventId}:2026-12-01`;
    const k1 = await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: c.id,
      sourceId: "acc-42",
      dedupeKey: day,
    });
    const k2 = await emit(ws, {
      kind: "key_account",
      eventId: ws.eventId,
      leadId: (await conversation(ws, c.company)).id,
      sourceId: "acc-42",
      dedupeKey: day,
    });
    assert.equal(k2.id, k1.id);
    assert.deepEqual(
      (await settled(ws, k1.id, 2)).map((r) => [r.channel, r.status]),
      [
        ["teamsish", "succeeded"],
        ["test", "succeeded"],
      ],
    );
  });

  test("retry with backoff until sent; a thrown channel error retries with its class name only; permanent failure and max attempts go dead", async () => {
    const ws = await h.workspace("SigB");
    const c = await conversation(ws);
    all.script.push({ status: "retry", error: "http_503" }, new TypeError("secret payload text"));
    const s = await emit(ws, { kind: "mention", eventId: ws.eventId, leadId: c.id, sourceId: `note-${randomUUID()}` });
    const [r] = await settled(ws, s.id, 1);
    assert.deepEqual([r!.status, r!.attempts], ["succeeded", 3]);
    assert.deepEqual(
      of(all, s.id).map((d) => d.attempt),
      [1, 2, 3],
    );

    all.script.push({ status: "failed", error: "token_invalid" });
    const f = await emit(ws, { kind: "help", eventId: ws.eventId, leadId: null, sourceId: `help-${randomUUID()}` });
    const [fr] = await settled(ws, f.id, 1);
    assert.deepEqual([fr!.status, fr!.attempts, fr!.last_error], ["dead", 1, "token_invalid"]);

    all.script.push(
      { status: "retry", error: "e1" },
      { status: "retry", error: "e2" },
      new TypeError("secret payload text"),
    );
    const m = await emit(ws, { kind: "help", eventId: ws.eventId, leadId: null, sourceId: `help-${randomUUID()}` });
    const [mr] = await settled(ws, m.id, 1);
    assert.deepEqual(
      [mr!.status, mr!.attempts, mr!.last_error],
      ["dead", 3, "exception:TypeError"],
      "dead letter after maxAttempts; no exception message stored",
    );
    assert.equal(of(all, m.id).length, 3);
  });

  test("an expired signal and a signal of an erased conversation are skipped without calling the channel; done deliveries are not repeated", async () => {
    const ws = await h.workspace("SigC");
    const e = await emit(ws, {
      kind: "help",
      eventId: ws.eventId,
      leadId: null,
      sourceId: `help-${randomUUID()}`,
      expiresAt: new Date(Date.now() - 1000).toISOString(),
    });
    const [er] = await settled(ws, e.id, 1);
    assert.deepEqual([er!.status, er!.last_error], ["skipped", "expired"]);
    assert.equal(of(all, e.id).length, 0);

    const c = await conversation(ws);
    await h.db.command(sys(ws), (tx) =>
      eraseLead(tx, h.jobs, c.id, { propagate: false, reason: "dsar", hashKey: "x" }),
    );
    const g = await emit(ws, { kind: "top_lead", eventId: ws.eventId, leadId: c.id, sourceId: c.id });
    assert.deepEqual(
      (await settled(ws, g.id, 2)).map((r) => [r.channel, r.status, r.last_error]),
      [
        ["teamsish", "skipped", "conversation_gone"],
        ["test", "skipped", "conversation_gone"],
      ],
    );
    assert.equal(of(all, g.id).length + of(audience, g.id).length, 0);

    const ok = await emit(ws, { kind: "handover", eventId: ws.eventId, leadId: null, sourceId: `ho-${randomUUID()}` });
    await settled(ws, ok.id, 1);
    assert.deepEqual(await h.signals.deliver(ws.tenantId, ok.id, "test"), { kind: "done" });
    assert.deepEqual(await h.signals.fanout(ws.tenantId, ok.id), ["test"]);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(of(all, ok.id).length, 1, "a repeated fan-out or job run does not deliver twice");
  });

  test("tenant isolation: RLS is forced on both tables; another workspace sees no signal and cannot write one for a foreign event", async () => {
    const forced = (
      await h.owner.query(
        "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname in ('booth_signal', 'booth_signal_delivery') order by relname",
      )
    ).rows;
    assert.deepEqual(
      forced.map((r) => [r.relname, r.relrowsecurity, r.relforcerowsecurity]),
      [
        ["booth_signal", true, true],
        ["booth_signal_delivery", true, true],
      ],
    );
    const a = await h.workspace("SigIsoA");
    const b = await h.workspace("SigIsoB");
    const s = await emit(a, { kind: "help", eventId: a.eventId, leadId: null, sourceId: `help-${randomUUID()}` });
    await settled(a, s.id, 1);
    const seen = await h.db.read(
      b.tenantId,
      async (q) =>
        (await q.query("select count(*)::int as n from booth_signal")).rows[0].n +
        (await q.query("select count(*)::int as n from booth_signal_delivery")).rows[0].n,
    );
    assert.equal(seen, 0);
    await assert.rejects(
      emit(b, { kind: "help", eventId: a.eventId, leadId: null, sourceId: `help-${randomUUID()}` }),
      /foreign key|violates/,
    );
  });
});
