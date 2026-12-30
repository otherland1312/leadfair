// @relation(TST-020, REQ-F-035, TST-019, REQ-F-026, TST-012, REQ-F-020, REQ-F-037, REQ-F-100, REQ-F-023, scope=file)
// Airplane-mode E2E, logic level and headless. No phone or
// emulator runs here, so the device is the real capture-core (quick scan, repository, upload queue,
// uploader) on node:sqlite, and "the network" is the in-process API with real Postgres (RLS), real
// graphile-worker jobs and the fake CRM. Downloads are the real sync-rule queries for the device's
// token. The same flow on a device is scripted for Maestro in apps/mobile/e2e/ (not run here).
// card, badge decode, QR, typed lead, all offline; data
// survives an app kill. manual entry offline. all capture
// paths in one app. status per report, consent with signature.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QuickScan, buildList, leadStatus, parseJson } from "@leadfair/capture-core";
import type { Questionnaire } from "@leadfair/domain";
import { harness, type Harness } from "../helpers/harness.ts";
import { openSyncSource, type SyncSource } from "../helpers/sync-source.ts";
import { simApp, type SimApp } from "../helpers/device.ts";

let h: Harness;
let W: Awaited<ReturnType<Harness["workspace"]>>;
let syncDb: SyncSource;
let dir: string;

before(async () => {
  h = await harness();
  W = await h.workspace("Airplane");
  await h.call("PUT", `/api/events/${W.eventId}/badge-provider`, {
    token: W.ownerToken,
    body: { provider: { provider: "fake" } },
  });
  syncDb = await openSyncSource();
  dir = mkdtempSync(join(tmpdir(), "lc-airplane-"));
});
after(async () => {
  rmSync(dir, { recursive: true, force: true });
  await syncDb?.end();
  await h?.stop();
});

const VCARD =
  "BEGIN:VCARD\nVERSION:3.0\nN:Lambert;Pierre\nORG:Arvel Automation\nEMAIL:p.lambert@arvel.example\nEND:VCARD";
const CARD =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

// @relation(TST-020, TST-019, TST-012, REQ-F-035, REQ-F-026, REQ-F-020, REQ-F-037, REQ-F-100, scope=range_start)
test("airplane mode: capture everything offline, kill the app, reconnect, everything arrives", async () => {
  const file = join(dir, "phone.db");
  let app: SimApp = await simApp(h, W.deviceKey, syncDb, { path: file });
  // online once (sign-in): events and questionnaire arrive, the clock offset is learned
  assert.ok(await app.download());
  const ev = (await app.repo.event(W.eventId))!;
  const q: Questionnaire = ev.questionnaire;
  assert.ok(q.questions.length > 0, "questionnaire synced to the phone");

  // ---- airplane mode on
  app.net.online = false;
  const qs = new QuickScan(app.repo, { eventId: W.eventId, capturedBy: "booth-1" });
  const card = await qs.card(CARD); // card photo, extraction later
  const badge = await qs.code("LC-1002", "badge"); // badge, provider lookup later
  const qr = await qs.code(VCARD, "qr"); // QR vCard, decoded on the phone
  assert.deepEqual([card.kind, badge?.kind, qr?.kind], ["card_saved", "badge_queued", "captured"]);
  const manual = await app.repo.create({
    eventId: W.eventId,
    source: "manual",
    capturedBy: "booth-1",
    contact: {
      firstName: "Lena",
      lastName: "Hoffmann",
      company: "Hoffmann Fluidtechnik",
      email: "l.hoffmann@hf.example",
    },
  });
  const ids = {
    card: (card as { leadId: string }).leadId,
    badge: (badge as { leadId: string }).leadId,
    qr: (qr as { leadId: string }).leadId,
    manual,
  };

  // questionnaire + consent with the visitor's signature, on every lead
  for (const id of Object.values(ids)) {
    await app.repo.setAnswer(id, "interest", ["Sensors"]);
    await app.repo.setAnswer(id, "timeline", "< 3 months");
    await app.repo.setAnswer(id, "budget", true);
    await app.repo.setAnswer(id, "followup", "Offer");
    await app.repo.setConsent(id, {
      marketingEmail: id !== ids.badge,
      partnerShare: false,
      capturedAt: new Date().toISOString(),
      noticeVersion: "consent-text-v3",
      language: "en",
      signature: "M4 20 C 20 4, 40 36, 60 12",
    });
    assert.equal((await app.repo.complete(id, q)).canComplete, true);
  }
  await assert.rejects(app.uploader.uploadOnce(), /upload failed: network unreachable/);
  const statuses = async () => {
    const pending = await app.db.pendingIds("leads");
    return Object.fromEntries(
      await Promise.all(
        Object.entries(ids).map(async ([k, id]) => [
          k,
          leadStatus((await app.repo.get(id))!, { pending, uploading: new Set(), issues: new Set() }),
        ]),
      ),
    );
  };
  assert.deepEqual(await statuses(), { card: "queued", badge: "queued", qr: "queued", manual: "queued" });

  // ---- the app is killed and restarted, still offline
  app.close();
  app = await simApp(h, W.deviceKey, syncDb, { path: file });
  app.net.online = false;
  const after = await app.repo.list(W.eventId);
  assert.equal(after.length, 4, "all four reports survive the kill");
  assert.equal(
    parseJson<{ signature?: string }>((await app.repo.get(ids.manual))!.consent, {}).signature,
    "M4 20 C 20 4, 40 36, 60 12",
  );
  assert.equal(
    buildList(after, q, { pending: await app.db.pendingIds("leads"), uploading: new Set(), issues: new Set() }).every(
      (i) => i.status === "queued",
    ),
    true,
  );

  // ---- airplane mode off
  app.net.online = true;
  await app.uploader.drain();
  assert.equal(app.db.queueLength(), 0);
  // server pipeline: card extraction backfill (mock extractor), badge lookup (fake pretix-like provider), CRM push
  await h.until(async () => {
    const leads = (await h.call("GET", "/api/leads", { token: W.deviceKey })).json as any[];
    return Object.values(ids).every((id) => leads.find((l) => l.id === id)?.sync.status === "synced");
  }, 30_000);
  assert.ok(await app.download());
  assert.deepEqual(await statuses(), { card: "crm", badge: "crm", qr: "crm", manual: "crm" });
  const badgeRow = (await app.repo.get(ids.badge))!;
  assert.deepEqual(
    [badgeRow.first_name, badgeRow.last_name],
    ["Jonas", "Weber"],
    "badge name followed after reconnect, no rescan",
  );
  const cardRow = (await app.repo.get(ids.card))!;
  assert.ok(cardRow.last_name, "card fields filled by the server-side extraction");
  assert.equal(cardRow.card_image, null, "card images are not downloaded again");
  for (const id of Object.values(ids))
    assert.equal((await app.repo.get(id))!.score, 90, "server score = device score (40 + 30 + 20)");
  const crm = h.fakeCrm(W.tenantId);
  assert.ok([...crm.contacts.values()].some((c: any) => c.lastName === "Lambert"));
  app.close();
});
// @relation(TST-020, TST-019, TST-012, REQ-F-035, REQ-F-026, REQ-F-020, REQ-F-037, REQ-F-100, scope=range_end)
