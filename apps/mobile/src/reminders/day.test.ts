// @relation(US-331, US-337, US-211, US-303, US-205, scope=file)
// Booth-day logic: verdict sentence (booth text), unfinished stack + first missing
// step, "Needs you" grouping and reminder count, delete case, row title
// (no "Name follows when online" while online; provisional names).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { CaptureFlow, LeadRepo, openDevice } from "@leadfair/capture-core";
import { SqliteLocalDb } from "../../../../packages/capture-core/src/testing/sqlite.ts";
import { deleteCase, firstMissingStep, groupList, remindable, rowTitle, unfinishedRows } from "./day.ts";
import { translate } from "../i18n/catalogue.ts";
import { NOW, Q, iso, list, row } from "./fixtures.ts";

// @relation(US-211, scope=range_start)
describe("scan now, qualify later: today's unfinished, opening at the first missing step", () => {
  // @relation(US-211-AC1, US-218, scope=range_start)
  test("newest first; contact → questions → consent; non-sales types skip the questions", () => {
    const badgeOnly = row({
      first_name: null,
      last_name: null,
      company: null,
      raw_qr: "BADGE-1234",
      source: "badge",
      completed_at: null,
      answers: "{}",
      captured_at: iso(60_000),
    });
    const empty = row({
      first_name: null,
      last_name: null,
      company: null,
      source: "card",
      completed_at: null,
      answers: "{}",
      captured_at: iso(30_000),
    });
    const noAnswers = row({ completed_at: null, answers: "{}", captured_at: iso(90_000) });
    const answered = row({ completed_at: null, captured_at: iso(120_000) });
    const competitor = row({
      completed_at: null,
      answers: "{}",
      contact_type: "competitor",
      captured_at: iso(150_000),
    });
    const done = row();
    const yesterday = row({ completed_at: null, captured_at: iso(30 * 3600_000) });
    const u = unfinishedRows(list([done, competitor, answered, noAnswers, badgeOnly, empty, yesterday]), NOW);
    // yesterday's unfinished conversations stay in the sheet (oldest last)
    assert.deepEqual(
      u.map((r) => r.id),
      [empty.id, badgeOnly.id, noAnswers.id, answered.id, competitor.id, yesterday.id],
    );
    assert.deepEqual(
      u.map((r) => r.step),
      [0, 1, 1, 2, 1, 2],
    );
    assert.deepEqual(
      u.map((r) => r.missing),
      [2, 2, 2, 0, 0, 0],
      "a competitor has no missing answers",
    );
  });
  // @relation(US-211-AC1, US-218, scope=range_end)
});
// @relation(US-211, scope=range_end)

// @relation(US-303, scope=range_start)
describe("quiet slots: 'Needs you' on top, reminder count", () => {
  // @relation(US-303-AC1, scope=range_start)
  test("conversations missing answers group on top (any day), newest first; refused changes first", () => {
    const a = row({ completed_at: null, answers: "{}", captured_at: iso(3600_000) });
    const b = row({ completed_at: null, answers: "{}", captured_at: iso(30 * 3600_000) });
    const refused = row({ captured_at: iso(5 * 3600_000) });
    const ok = row();
    const g = groupList(list([ok, b, a, refused], [], [refused.id]));
    assert.deepEqual(
      g.needs.map((i) => i.row.id),
      [refused.id, a.id, b.id],
    );
    assert.deepEqual(
      g.rest.map((i) => i.row.id),
      [ok.id],
    );
    // an unfinished conversation without missing answers also needs the booth
    const fin = row({ completed_at: null });
    assert.deepEqual(
      groupList(list([fin])).needs.map((i) => i.row.id),
      [fin.id],
    );
    assert.equal(firstMissingStep(g.needs[1]!), 1, "opens at the missing question");
  });
  // @relation(US-303-AC1, scope=range_end)

  // @relation(US-303-AC2, scope=range_start)
  test("reminders count only open work (not completed, answers missing, not deleted)", () => {
    assert.equal(
      remindable(
        list([
          row(),
          row({ completed_at: null, answers: "{}" }),
          row({ completed_at: null, answers: "{}", contact_type: "press" }),
          row({ completed_at: null, answers: "{}", deleted_at: iso(1) }),
        ]),
      ),
      2,
      "every unfinished conversation (C-B1), not deleted",
    );
  });
  // @relation(US-303-AC2, scope=range_end)
});
// @relation(US-303, scope=range_end)

// @relation(US-205, scope=range_start)
describe("delete states its case", () => {
  // @relation(US-205-AC2, scope=range_start)
  test("not sent yet / on the server / already in the CRM", () => {
    assert.equal(deleteCase({ tenant_id: null, crm_status: null }), "notsent");
    assert.equal(deleteCase({ tenant_id: "t1", crm_status: "pending" }), "sent");
    assert.equal(deleteCase({ tenant_id: "t1", crm_status: "synced" }), "incrm");
    assert.equal(translate("en", "lead.delete.notsent"), "Not sent yet: removed everywhere.");
    assert.equal(
      translate("en", "lead.delete.incrm"),
      "Already in the CRM: removed here and from the event. The CRM record stays (your admin can remove it).",
    );
    assert.equal(
      translate("de", "lead.delete.incrm"),
      "Schon im CRM: hier und aus der Messe entfernt. Der CRM-Eintrag bleibt (der Admin kann ihn entfernen).",
    );
  });
  // @relation(US-205-AC2, scope=range_end)
});
// @relation(US-205, scope=range_end)

describe("row title: names, provisional names, and the truth about 'name follows'", () => {
  const words = {
    checking: "Card · checking",
    offline: "Name follows when online",
    newLead: "New lead",
    badge: (b: string) => `Badge ${b}`,
  };
  test("online, a card without a name says 'checking', never 'Name follows when online'", () => {
    const card = row({ first_name: null, last_name: null, company: null, source: "card" });
    assert.equal(rowTitle(card, null, { online: true }, words).text, "Card · checking");
    assert.equal(rowTitle(card, null, { online: false }, words).text, "Name follows when online");
    assert.equal(
      rowTitle(
        row({ first_name: null, last_name: null, company: null, source: "badge", raw_qr: "X-55501234" }),
        null,
        { online: true },
        words,
      ).text,
      "Badge ···1234",
    );
    assert.equal(
      rowTitle(
        row({ first_name: null, last_name: null, company: null, source: "manual" }),
        null,
        { online: false },
        words,
      ).text,
      "New lead",
    );
  });

  test("the same name as CaptureFlow.display(): typed/server first, else provisional on-device OCR", async () => {
    const db = new SqliteLocalDb();
    const device = await openDevice(db, { clock: { now: () => NOW }, random: (k) => new Uint8Array(randomBytes(k)) });
    const repo = new LeadRepo(device);
    const flow = new CaptureFlow({
      repo,
      api: null,
      online: () => false,
      readImage: async () => null,
      releaseImage: () => {},
      deleteImage: () => {},
      sweepFiles: () => {},
      wipeFiles: () => {},
      now: () => NOW,
    });
    const id = await flow.cardCaptured({ eventId: "e1", capturedBy: "jonas", uri: "leadfaircard://x", cropped: true });
    await flow.ocrArrived(
      id,
      "Anna Becker\nSales Director\nBecker Antriebe GmbH\nanna.becker@becker-antriebe.de\n+49 511 123456",
    );
    const meta = await db.getOptional<{ provisional: string }>("SELECT provisional FROM capture_meta WHERE id = ?", [
      id,
    ]);
    const r = (await repo.get(id))!;
    const shown = await flow.display(id);
    const t = rowTitle(r, meta, { online: false }, words);
    assert.equal(t.text, shown.name);
    assert.equal(t.provisional, shown.provisional);
    assert.equal(t.provisional, true);
    await repo.updateContact(id, { firstName: "Anne", lastName: "Becker" });
    const r2 = (await repo.get(id))!;
    assert.equal(rowTitle(r2, meta, { online: false }, words).text, (await flow.display(id)).name, "a typed name wins");
    assert.equal(rowTitle(r2, meta, { online: false }, words).provisional, false);
  });
});

// @relation(US-222, scope=range_start)
describe("check only the fields the app was unsure about", () => {
  // @relation(US-222-AC1, scope=range_start)
  test("only unsure (low confidence) and conflicting fields are marked; phone reads are offered", async () => {
    const { fieldHints } = await import("./day.ts");
    const h = fieldHints({
      current: { firstName: "Anna", lastName: "Becker", phone: "+49 511 12345", email: "" },
      suggestions: JSON.stringify([{ field: "lastName", current: "Becker", proposed: "Böcker" }]),
      provisional: JSON.stringify({ email: "anna@becker.de", firstName: "Anna" }),
      checks: JSON.stringify(["phone"]),
    });
    assert.deepEqual(
      h.lastName,
      { check: true, suggestion: "Böcker" },
      "user edits win: the server value is only a suggestion",
    );
    assert.deepEqual(
      h.email,
      { check: false, provisional: "anna@becker.de" },
      "a phone read is offered, not marked 'Please check'",
    );
    assert.deepEqual(h.phone, { check: true });
    assert.equal(h.firstName, undefined, "a field the user has is not overwritten by a provisional value");
    assert.equal(h.company, undefined);
  });
  // @relation(US-222-AC1, scope=range_end)

  // @relation(US-206, scope=range_start)
  test("the no-scan interest chips: the intention question, else the first choice question", async () => {
    const { interestQuestion } = await import("./day.ts");
    assert.equal(interestQuestion(Q.questions)?.id, "interest");
    assert.equal(
      interestQuestion([
        ...Q.questions,
        { id: "topic", label: "Topic", type: "single", options: ["A"], intention: true } as never,
      ])?.id,
      "topic",
    );
  });
  // @relation(US-206, scope=range_end)
});
// @relation(US-222, scope=range_end)
