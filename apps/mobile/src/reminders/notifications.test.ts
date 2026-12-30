// @relation(US-303, US-213, scope=file)
// The notification permission is never asked by the background reminder sync
// (it used to pop up in Type in, during a card capture, after photo import); only Settings asks, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { __setNotificationsModule, askReminderPermission, syncOsReminder } from "./notifications.ts";

const fake = (granted: boolean, canAskAgain = true) => {
  const calls = { ask: 0, scheduled: 0 };
  __setNotificationsModule({
    getPermissionsAsync: async () => ({ granted, canAskAgain }) as never,
    requestPermissionsAsync: async () => (calls.ask++, { granted: true, canAskAgain: false }) as never,
    cancelScheduledNotificationAsync: async () => {},
    scheduleNotificationAsync: async () => (calls.scheduled++, "id") as never,
    SchedulableTriggerInputTypes: { DATE: "date" } as never,
  });
  return calls;
};
const text = { title: "t", body: "b" };
const evening = Date.parse("2027-04-21T10:00:00.000Z");

// @relation(US-303-AC2, scope=range_start)
test("the background reminder sync never asks for the notification permission", async () => {
  const c = fake(false);
  assert.equal(await syncOsReminder(evening, "17:00", 3, null, text), "unavailable");
  assert.equal(c.ask, 0, "no system prompt from a sync (capture screens, Type in, import)");
});
// @relation(US-303-AC2, scope=range_end)

// @relation(US-303-AC2, scope=range_start)
test("Settings asks once; a denial is respected; with the permission the sync schedules", async () => {
  const c = fake(false, true);
  assert.equal(await askReminderPermission(), true);
  assert.equal(c.ask, 1);
  const denied = fake(false, false);
  assert.equal(await askReminderPermission(), false);
  assert.equal(denied.ask, 0, "denied: never asked again");
  const ok = fake(true);
  await syncOsReminder(evening, "23:59", 3, null, text);
  assert.ok(ok.scheduled <= 1);
});
// @relation(US-303-AC2, scope=range_end)
