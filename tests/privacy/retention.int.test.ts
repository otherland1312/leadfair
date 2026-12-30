// @relation(TST-048, REQ-F-103, scope=file)
// Retention (SPEC-24): the purge removes items older than N days and writes an
// audit entry; unqualified and old leads are erased like a DSAR (without CRM propagation); leads still
// on their way to the CRM are kept; the daily cron fan-out reaches every tenant.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, type Harness } from "../helpers/harness.ts";
import { JOB_RETENTION_FANOUT } from "../../apps/api/src/privacy/jobs.ts";

let h: Harness;
before(async () => {
  h = await harness();
});
after(() => h?.stop());
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
/** a shortening waits for the cool-off; tests end it in the database */
const endCoolOff = (tenantId: string) =>
  h.db.command({ tenantId, actor: { type: "system", id: "test" } }, (tx) =>
    tx.q("update retention_policy set pending_effective_at = now() - interval '1 minute' where tenant_id = $1", [
      tenantId,
    ]),
  );
const png =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// @relation(TST-048, REQ-F-103, scope=range_start)
describe("retention policies and the purge job", () => {
  // @relation(REQ-F-103, scope=range_start)
  test("defaults; policy changes are validated and audited", async () => {
    const ws = await h.workspace("Policy");
    const r = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json;
    assert.deepEqual([r.rules.cardImagesDays, r.rules.unqualifiedLeadsDays, r.rules.allLeadsDays], [90, 365, null]);
    assert.equal(
      (await h.call("PUT", "/api/privacy/retention", { token: ws.ownerToken, body: { ...r.rules, cardImagesDays: 0 } }))
        .status,
      400,
    );
    assert.equal(
      (await h.call("PUT", "/api/privacy/retention", { token: ws.ownerToken, body: { ...r.rules, extra: 1 } })).status,
      400,
    );
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/retention", {
          token: ws.ownerToken,
          body: { ...r.rules, cardImagesDays: 120 },
        })
      ).status,
      200,
    );
    assert.equal((await h.call("GET", "/api/privacy/retention", { token: ws.deviceKey })).status, 403);
    const audit = (await h.call("GET", "/api/audit?entity=retention_policy", { token: ws.ownerToken })).json as any[];
    assert.equal(audit[0].action, "retention.policy_changed", "an extension applies at once");
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/retention", {
          token: ws.ownerToken,
          body: { ...r.rules, cardImagesDays: 30 },
        })
      ).json.pending.rules.cardImagesDays,
      30,
      "a shortening is scheduled",
    );
    assert.equal(
      ((await h.call("GET", "/api/audit?entity=retention_policy", { token: ws.ownerToken })).json as any[])[0].action,
      "retention.policy_change_scheduled",
    );
  });
  // @relation(REQ-F-103, scope=range_end)

  // @relation(US-403-AC1, scope=range_start)
  test("N = 30 for images: images older than 30 days are deleted, younger ones kept, and the purge is audited", async () => {
    const ws = await h.workspace("Images");
    const rules = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json.rules;
    await h.call("PUT", "/api/privacy/retention", { token: ws.ownerToken, body: { ...rules, cardImagesDays: 30 } });
    await endCoolOff(ws.tenantId);
    // drafts keep their card image (completed leads drop it at the CRM push already)
    const old = h.lead(ws.eventId, {
      source: "card",
      completedAt: undefined,
      cardImage: png,
      ocrText: "old card",
      capturedAt: daysAgo(40),
      contact: { lastName: "Old" },
    });
    const young = h.lead(ws.eventId, {
      source: "card",
      completedAt: undefined,
      cardImage: png,
      ocrText: "young card",
      capturedAt: daysAgo(10),
      contact: { lastName: "Young" },
    });
    for (const l of [old, young])
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    const run = await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken });
    assert.equal(run.json.cardImages, 1);
    const rows = (
      await h.db.read(ws.tenantId, (q) =>
        q.query(
          "select id, card_image is null as gone, ocr_text is null as ocr_gone from lead where id = any($1::uuid[])",
          [[old.id, young.id]],
        ),
      )
    ).rows;
    assert.deepEqual(
      rows.find((x) => x.id === old.id),
      { id: old.id, gone: true, ocr_gone: true },
    );
    assert.deepEqual(
      rows.find((x) => x.id === young.id),
      { id: young.id, gone: false, ocr_gone: false },
    );
    const audit = (await h.call("GET", "/api/audit?entity=tenant", { token: ws.ownerToken })).json as any[];
    const swept = audit.find((a) => a.action === "retention.swept");
    assert.equal(swept.diff.cardImages, 1);
    assert.equal(swept.diff.rules.cardImagesDays, 30);
  });
  // @relation(US-403-AC1, scope=range_end)

  test("unqualified leads past N days are erased (tombstones, no CRM propagation); leads in flight and young leads stay", async () => {
    const ws = await h.workspace("Leads");
    const rules = (await h.call("GET", "/api/privacy/retention", { token: ws.ownerToken })).json.rules;
    // the highest allowed bar (floor: 90) and answers that score low make these leads unqualified
    assert.equal(
      (
        await h.call("PUT", "/api/privacy/retention", {
          token: ws.ownerToken,
          body: { ...rules, unqualifiedLeadsDays: 30, qualifiedScoreMin: 90 },
        })
      ).status,
      200,
    );
    await endCoolOff(ws.tenantId);
    const low = { interest: ["Sensors"], followup: "Offer", timeline: "> 12 months", budget: false };
    const tag = randomUUID().slice(0, 6);
    const oldSynced = h.lead(ws.eventId, {
      answers: low,
      capturedAt: daysAgo(60),
      contact: { lastName: `OldSynced${tag}`, email: `old-${tag}@ret.test` },
    });
    const oldDraft = h.lead(ws.eventId, {
      answers: low,
      capturedAt: daysAgo(60),
      completedAt: undefined,
      contact: { lastName: `OldDraft${tag}` },
    });
    const young = h.lead(ws.eventId, {
      answers: low,
      capturedAt: daysAgo(5),
      contact: { lastName: `Young${tag}`, email: `young-${tag}@ret.test` },
    });
    for (const l of [oldSynced, oldDraft, young])
      assert.equal((await h.call("PUT", `/api/leads/${l.id}`, { token: ws.deviceKey, body: l })).status, 200);
    await h.until(
      async () =>
        (await h.call("GET", `/api/leads/${oldSynced.id}`, { token: ws.ownerToken })).json.sync?.status === "synced",
    );
    // an old lead whose CRM push failed: still on its way, so retention keeps it
    const inFlight = h.lead(ws.eventId, {
      answers: low,
      capturedAt: daysAgo(60),
      contact: { lastName: `InFlight${tag}`, email: `inflight-${tag}@ret.test` },
    });
    await h.call("PUT", `/api/leads/${inFlight.id}`, { token: ws.deviceKey, body: inFlight });
    await h.until(async () =>
      ["synced", "review"].includes(
        (await h.call("GET", `/api/leads/${inFlight.id}`, { token: ws.ownerToken })).json.sync?.status,
      ),
    );
    await h.db.command({ tenantId: ws.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      tx.q("update lead_sync set status = 'error', reason = 'x' where lead_id = $1", [inFlight.id]),
    );
    const run = (await h.call("POST", "/api/privacy/retention/run", { token: ws.ownerToken })).json;
    assert.equal(run.leadsErased, 2);
    assert.equal(run.leadsHeld, 1, "the lead being pushed is held and reported");
    const st = (
      await h.db.read(ws.tenantId, (q) =>
        q.query("select id, erased_at is not null as erased, contact from lead where id = any($1::uuid[])", [
          [oldSynced.id, oldDraft.id, young.id, inFlight.id],
        ]),
      )
    ).rows;
    const by = Object.fromEntries(st.map((x) => [x.id, x]));
    assert.deepEqual(
      [by[oldSynced.id].erased, by[oldDraft.id].erased, by[young.id].erased, by[inFlight.id].erased],
      [true, true, false, false],
    );
    assert.deepEqual(by[oldSynced.id].contact, {});
    assert.equal(
      (
        await h.db.read(ws.tenantId, (q) =>
          q.query("select count(*)::int as n from crm_erasure where status = 'pending'"),
        )
      ).rows[0].n,
      0,
      "retention never deletes in the CRM",
    );
    const audit = (await h.call("GET", "/api/audit?limit=1000", { token: ws.ownerToken })).json as any[];
    assert.equal(audit.filter((a) => a.action === "privacy.lead_erased" && a.diff.reason === "retention").length, 2);
  });

  test("the daily cron fan-out sweeps every tenant under its own tenant context", async () => {
    const a = await h.workspace("CronA");
    const b = await h.workspace("CronB");
    const ids = (await h.db.unscoped("select * from sched_tenant_ids()", [])).rows.map((r) => r.tenant_id);
    assert.ok(ids.includes(a.tenantId) && ids.includes(b.tenantId));
    const crontabs = await h.jobsPool.query("select identifier from graphile_worker._private_known_crontabs");
    // one cron mechanism (parsedCronItems); the identifier is the namespaced task name
    assert.ok(
      crontabs.rows.some((r) => r.identifier === `${h.namespace}.${JOB_RETENTION_FANOUT}`),
      "the schedule is registered with the job runner",
    );
    await h.db.command({ tenantId: a.tenantId, actor: { type: "system", id: "test" } }, (tx) =>
      h.jobs.enqueue(tx.client, JOB_RETENTION_FANOUT, { tenantId: a.tenantId }),
    );
    for (const ws of [a, b]) {
      await h.until(async () =>
        ((await h.call("GET", "/api/audit?entity=tenant", { token: ws.ownerToken })).json as any[]).some(
          (x) => x.action === "retention.swept" && x.actor.id === "retention",
        ),
      );
    }
  });
});
// @relation(TST-048, REQ-F-103, scope=range_end)
