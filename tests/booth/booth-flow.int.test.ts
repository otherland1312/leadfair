// @relation(US-211-AC2, US-219-AC4, US-218-AC2, US-205-AC3, US-218, scope=file)
// Booth flow against the real API + Postgres (RLS forced) + the sync-rule download, with the real
// capture-core on node:sqlite (tests/helpers/device.ts): the minimum lead, the one-tap rating
// changed after the fact (phone side), a non-sales contact type that skips the questionnaire
// (phone side), and delete = server tombstone excluded from reports. The console
// grid/filter/export halves of /219, the KPI exclusion and the CRM mapping are tested elsewhere.
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { harness, demoEvent, type Harness } from "../helpers/harness.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp } from "../helpers/device.ts";

let h: Harness;
let W: Awaited<ReturnType<Harness["workspace"]>>;
let syncDb: SyncSource;

before(async () => {
  h = await harness();
  W = await h.workspace("Booth");
  syncDb = await openSyncSource();
});
after(async () => {
  await syncDb?.end();
  await h?.stop();
});

const server = async (id: string) =>
  ((await h.call("GET", "/api/leads", { token: W.deviceKey })).json as any[]).find((l) => l.id === id);
const raw = async (id: string) =>
  (
    await h.db.read(W.tenantId, (q) =>
      q.query("select rating, contact_type, completed_at, deleted_at, answers from lead where id = $1", [id]),
    )
  ).rows[0];

describe("booth flow (int)", () => {
  // @relation(US-211-AC2, scope=range_start)
  test("a minimum lead (identity + rating) is valid and syncs; required questions block complete, never saving", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "badge",
      capturedBy: "jonas",
      rawQr: `BADGE-${randomUUID().slice(0, 8)}`,
    });
    await app.repo.setRating(id, "A");
    // one answer of two required: complete refuses, the answer is still saved and syncs
    await app.repo.setAnswer(id, "interest", ["Drives"]);
    const v = await app.repo.complete(id, demoEvent.questionnaire);
    assert.equal(v.canComplete, false, "required answers block completion");
    assert.ok(v.missingRequired.length > 0);
    await app.uploader.drain();
    const s = await raw(id);
    assert.ok(s, "the minimum lead reached the server");
    assert.equal(s.rating, "A");
    assert.equal(s.completed_at, null, "not completed");
    assert.deepEqual(s.answers, { interest: ["Drives"] }, "saving was never blocked");
    assert.ok(await server(id), "visible to the capturer");
    app.close();
  });
  // @relation(US-211-AC2, scope=range_end)

  // @relation(US-219-AC4, scope=range_start)
  test("the rating set with one tap can be changed; the last tap wins on the server and comes back to the phone", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Rita", lastName: `Rating-${randomUUID().slice(0, 6)}`, company: "ABC AG" },
    });
    await app.repo.setRating(id, "C");
    await app.uploader.drain();
    assert.equal((await raw(id)).rating, "C");
    await app.repo.setRating(id, "B");
    await app.uploader.drain();
    assert.equal((await raw(id)).rating, "B", "changed any time (LWW)");
    await syncDb.caughtUp();
    assert.ok(await app.download());
    assert.equal((await app.repo.get(id))?.rating, "B", "the device holds the same rating after the download");
    app.close();
  });
  // @relation(US-219-AC4, scope=range_end)

  // @relation(US-218-AC2, scope=range_start)
  test("a non-sales type completes without the questionnaire and syncs with its type", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Carl", lastName: `Competitor-${randomUUID().slice(0, 6)}`, company: "Rival GmbH" },
    });
    await app.repo.setContactType(id, "competitor");
    // the lead screen completes a non-sales conversation with the questions collapsed: no answers needed
    assert.equal(
      (await app.repo.complete(id, demoEvent.questionnaire)).canComplete,
      false,
      "with the questionnaire it would be blocked",
    );
    assert.equal((await app.repo.complete(id, { ...demoEvent.questionnaire, questions: [] })).canComplete, true);
    await app.uploader.drain();
    const s = await raw(id);
    assert.equal(s.contact_type, "competitor");
    assert.ok(s.completed_at, "completed on the server");
    assert.deepEqual(s.answers, {});
    app.close();
  });
  // @relation(US-218-AC2, scope=range_end)

  // @relation(US-205, scope=range_start)
  test("Undo after the tombstone reached the server brings the lead back on the server", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Un", lastName: `Do-${randomUUID().slice(0, 6)}`, company: "Undo AG" },
    });
    await app.uploader.drain();
    await app.repo.discard(id);
    await app.uploader.drain();
    assert.ok((await raw(id)).deleted_at, "tombstoned");
    await app.repo.restoreDiscarded(id);
    await app.uploader.drain();
    assert.equal((await raw(id)).deleted_at, null, "restored on the server");
    app.close();
  });
  // @relation(US-205, scope=range_end)

  // @relation(US-205, scope=range_start)
  test("a delete and its Undo queued together upload as 'not deleted'", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Quick", lastName: `Undo-${randomUUID().slice(0, 6)}`, company: "Q AG" },
    });
    await app.uploader.drain();
    await app.repo.discard(id);
    await app.repo.restoreDiscarded(id);
    await app.uploader.drain();
    assert.equal((await raw(id)).deleted_at, null);
    app.close();
  });
  // @relation(US-205, scope=range_end)

  // @relation(US-218-AC2, scope=range_start)
  // the CRM outcome of a completed non-sales conversation: the CRM push exempts minimum leads from the
  // required-answers check.
  test("a completed non-sales conversation is not refused by the CRM push", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Pia", lastName: `Press-${randomUUID().slice(0, 6)}`, company: "Daily News" },
    });
    await app.repo.setContactType(id, "press");
    await app.repo.complete(id, { ...demoEvent.questionnaire, questions: [] });
    await app.uploader.drain();
    await h
      .until(
        async () =>
          !!(await h.db.read(W.tenantId, (q) => q.query("select status from lead_sync where lead_id = $1", [id])))
            .rows[0],
        15_000,
      )
      .catch(() => {});
    const st = (
      await h.db.read(W.tenantId, (q) => q.query("select status, reason from lead_sync where lead_id = $1", [id]))
    ).rows[0];
    assert.notEqual(st?.status, "error", `CRM push: ${st?.reason}`);
    app.close();
  });
  // @relation(US-218-AC2, scope=range_end)

  // @relation(US-205-AC3, scope=range_start)
  test("a deleted lead is tombstoned on the server and excluded from reports", async () => {
    const app = await simApp(h, W.deviceKey, syncDb);
    const id = await app.repo.create({
      eventId: W.eventId,
      source: "manual",
      capturedBy: "jonas",
      contact: { firstName: "Del", lastName: `Ete-${randomUUID().slice(0, 6)}`, company: "Oops GmbH" },
    });
    await app.repo.complete(id, { ...demoEvent.questionnaire, questions: [] });
    await app.uploader.drain();
    const before = (await h.call("GET", `/api/dashboard/analytics?event=${W.eventId}`, { token: W.ownerToken })).json;
    await app.repo.discard(id);
    await app.uploader.drain();
    const s = await raw(id);
    assert.ok(s.deleted_at, "tombstone on the server");
    assert.equal(await server(id), undefined, "gone from the lead list");
    const afterA = (await h.call("GET", `/api/dashboard/analytics?event=${W.eventId}`, { token: W.ownerToken })).json;
    assert.equal(afterA.total, before.total - 1, "excluded from the report counts");
    app.close();
  });
  // @relation(US-205-AC3, scope=range_end)
});
