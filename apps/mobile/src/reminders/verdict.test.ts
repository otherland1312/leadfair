// The end-of-day sentence and the row status come from
// one model (`boothState`), truthful in every state: unfinished, on the phone (online / offline / stale /
// from yesterday), refused, needs answers, CRM data error, CRM paused, sent, in the CRM, empty.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { LeadListItem } from "@leadfair/capture-core";
import { boothState, rowState, verdict, STALE_MS } from "./day.ts";
import { translate } from "../i18n/catalogue.ts";
import { NOW, iso, list, row } from "./fixtures.ts";
const local = (p = {}) => row({ tenant_id: null, crm_status: null, ...p });
const say = (items: LeadListItem[], online = true, lang: "en" | "de" = "en") => {
  const v = verdict(items, { now: NOW, online });
  return translate(lang, v.key as never, v.params);
};

// @relation(US-331, scope=range_start)
describe("one model for the verdict and the row status", () => {
  // @relation(US-331-AC1, scope=range_start)
  test("unfinished (every answer given, not completed) is never 'sent / CRM confirms shortly'", () => {
    const onConsent = row({ completed_at: null, crm_status: null });
    const items = list([onConsent, row()]);
    assert.equal(boothState(items[0]!), "unfinished");
    assert.equal(rowState(items[0]!), "needs", "the row says it needs the booth, like the verdict");
    const v = verdict(items, { now: NOW, online: true });
    assert.equal(v.kind, "unfinished");
    assert.equal(say(items), "1 lead is not finished: open it to complete.");
    // a non-sales lead whose Done was never tapped is unfinished too
    assert.equal(
      boothState(list([row({ completed_at: null, contact_type: "competitor", answers: "{}" })])[0]!),
      "unfinished",
    );
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("needs answers: '2 leads need answers.'; ranks above the CRM pause", () => {
    const items = list([
      row({ completed_at: null, answers: "{}" }),
      row({ completed_at: null, answers: "{}" }),
      row({ crm_status: "paused" }),
    ]);
    assert.equal(verdict(items, { now: NOW, online: true }).kind, "needs");
    assert.equal(say(items), "2 leads need answers.");
    assert.equal(rowState(items[0]!), "needs");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("offline, recent: the same words as the offline banner, not a task", () => {
    const l = local();
    const items = list([l, row()], [l.id]);
    assert.equal(verdict(items, { now: NOW, online: false }).kind, "offline");
    assert.equal(say(items, false), "Offline. 1 lead is safe on this phone. Sync starts by itself.");
    assert.equal(rowState(items[0]!), "local");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("offline for over an hour: '… still on this phone: open the app on Wi-Fi.'", () => {
    const l = local({ captured_at: iso(STALE_MS + 60_000), updated_at: iso(STALE_MS + 60_000) });
    assert.equal(say(list([l], [l.id]), false), "1 still on this phone: open the app on Wi-Fi.");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("yesterday's leads still on the phone count in the morning", () => {
    const y = [local({ captured_at: iso(10 * 3600_000 + 18 * 3600_000) }), local({ captured_at: iso(28 * 3600_000) })];
    const items = list(
      [...y, row()],
      y.map((r) => r.id),
    );
    const v = verdict(items, { now: NOW, online: false });
    assert.equal(v.kind, "onphone");
    assert.equal(say(items, false), "2 from yesterday still on this phone: open the app on Wi-Fi.");
    assert.equal(say(items, false, "de"), "2 von gestern noch auf diesem Telefon: App im WLAN öffnen.");
    // and "No leads today yet." never hides them
    assert.notEqual(
      verdict(
        list(
          y,
          y.map((r) => r.id),
        ),
        { now: NOW, online: true },
      ).kind,
      "empty",
    );
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("online and recent: being sent; online for over an hour: we keep trying (not 'open on Wi-Fi')", () => {
    const r = local({ updated_at: iso(60_000) });
    assert.equal(say(list([r], [r.id])), "1 lead is being sent.");
    const old = local({ captured_at: iso(STALE_MS + 120_000), updated_at: iso(STALE_MS + 60_000) });
    assert.equal(say(list([old], [old.id])), "1 lead waits to upload. We keep trying.");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("a CRM data error is not 'CRM paused … we send automatically'", () => {
    const err = row({ crm_status: "error" });
    const items = list([err, row()]);
    assert.equal(boothState(items[0]!), "crmerror");
    assert.notEqual(rowState(items[0]!), "paused");
    assert.equal(verdict(items, { now: NOW, online: true }).kind, "crmerror");
    assert.equal(say(items), "1 lead has a CRM problem. Your admin sees it in the console.");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, US-337, scope=range_start)
  test("only a real pause gets the calm pause sentence; > 1 h names the cause", () => {
    const items = list([row({ crm_status: "paused", updated_at: iso(STALE_MS + 1) }), row()]);
    assert.equal(rowState(items[0]!), "paused");
    assert.equal(say(items), "CRM paused for over an hour. Your leads are safe; we send automatically.");
    assert.equal(
      say(list([row({ crm_status: "paused" })])),
      "CRM is paused. Your leads are safe; we send automatically.",
    );
  });
  // @relation(US-331-AC1, US-337, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("a change the server refused has its own sentence", () => {
    const r = row();
    const items = list([r], [], [r.id]);
    assert.equal(boothState(items[0]!), "refused");
    assert.equal(say(items), "1 lead was refused by the server: open it.");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC1, scope=range_start)
  test("sent (completed, CRM pending), all in the CRM, empty day", () => {
    assert.equal(say(list([row({ crm_status: "pending" }), row()])), "All 2 leads are sent. The CRM confirms shortly.");
    assert.equal(rowState(list([row({ crm_status: "pending" })])[0]!), "sent");
    assert.equal(say(list(Array.from({ length: 47 }, () => row()))), "All 47 leads are in the CRM.");
    assert.equal(say(list(Array.from({ length: 47 }, () => row())), true, "de"), "Alle 47 Leads sind im CRM.");
    assert.equal(say(list([row()])), "The lead is in the CRM.", "ICU plural");
    assert.equal(
      say(list([row({ captured_at: iso(48 * 3600_000) })])),
      "No leads today yet.",
      "yesterday's CRM leads do not count today",
    );
    assert.equal(say([]), "No leads today yet.");
  });
  // @relation(US-331-AC1, scope=range_end)

  // @relation(US-331-AC2, scope=range_start)
  test("the Details carry every bucket", () => {
    const l = local();
    const v = verdict(
      list(
        [l, row(), row({ crm_status: "pending" }), row({ completed_at: null }), row({ crm_status: "error" })],
        [l.id],
      ),
      { now: NOW, online: true },
    );
    assert.deepEqual(v.details, {
      today: 5,
      onPhone: 1,
      sent: 1,
      inCrm: 1,
      paused: 0,
      needs: 0,
      unfinished: 1,
      refused: 0,
      crmError: 1,
      yesterday: 0,
    });
  });
  // @relation(US-331-AC2, scope=range_end)
});
// @relation(US-331, scope=range_end)
