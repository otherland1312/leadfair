// @relation(US-303-AC2, scope=file)
// The local reminder fires at the configured quiet time and at the first open of the next day,
// only while conversations still miss answers, and once per occasion.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { dueReminder, fired, msUntil, opened, osReminderAt, parseTime, type ReminderState } from "./schedule.ts";
import { dayKey } from "./day.ts";

const at = (d: number, h: number, m = 0) => new Date(2026, 10, d, h, m, 0).getTime();
const base: ReminderState = { time: "13:00", lastFired: null, lastOpenDay: dayKey(at(28, 8)) };

// @relation(US-303, scope=range_start)
describe("local reminders", () => {
  // @relation(US-303-AC2, scope=range_start)
  test("fires at the configured time, once, and only with open work", () => {
    assert.equal(dueReminder(at(28, 12, 59), base, 3, false), null, "not before 13:00");
    assert.equal(dueReminder(at(28, 13, 0), base, 3, false), "time");
    assert.equal(dueReminder(at(28, 13, 0), base, 0, false), null, "nothing open: no reminder");
    const after = fired(base, at(28, 13, 0));
    assert.equal(dueReminder(at(28, 15, 0), after, 3, true), null, "once per day and time");
    assert.equal(dueReminder(at(28, 13, 5), { ...base, time: null }, 3, false), null, "off");
    assert.equal(msUntil(at(28, 12, 0), "13:00"), 3600_000);
    assert.equal(msUntil(at(28, 14, 0), "13:00"), null);
  });
  // @relation(US-303-AC2, scope=range_end)

  // @relation(US-303-AC2, scope=range_start)
  test("fires at the first open of the next day if any remain", () => {
    const yesterday = fired(base, at(27, 13, 0));
    assert.equal(dueReminder(at(28, 7, 45), { ...yesterday, lastOpenDay: dayKey(at(27, 18)) }, 2, true), "morning");
    assert.equal(
      dueReminder(at(28, 7, 45), { ...yesterday, lastOpenDay: dayKey(at(27, 18)) }, 2, false),
      null,
      "a timer tick is not an app open",
    );
    const morning = fired(opened(yesterday, at(28, 7, 45)), at(28, 7, 45));
    assert.equal(dueReminder(at(28, 8, 30), morning, 2, true), null, "the second open that day stays quiet");
    assert.equal(dueReminder(at(28, 13, 0), morning, 2, false), "time", "the quiet-time reminder still comes");
    assert.equal(dueReminder(at(28, 7, 45), { ...yesterday, lastOpenDay: dayKey(at(27, 18)) }, 0, true), null);
  });
  // @relation(US-303-AC2, scope=range_end)

  test("time parsing", () => {
    assert.deepEqual(parseTime("13:00"), { h: 13, m: 0 });
    assert.equal(parseTime("25:00"), null);
    assert.equal(parseTime(null), null);
  });
});
// @relation(US-303, scope=range_end)

// @relation(US-303, scope=range_start)
describe("OS notification", () => {
  // @relation(US-303-AC2, scope=range_start)
  test("the OS notification is set for today's time while work is open, never twice, never when off", () => {
    assert.equal(osReminderAt(at(28, 9), "13:00", 2), at(28, 13));
    assert.equal(osReminderAt(at(28, 9), "13:00", 0), null, "nothing open");
    assert.equal(osReminderAt(at(28, 9), null, 2), null, "off");
    assert.equal(osReminderAt(at(28, 14), "13:00", 2), null, "passed today: the next app open reminds");
    assert.equal(
      osReminderAt(at(28, 9), "13:00", 2, { lastFired: new Date(at(28, 13, 5)).toISOString() }),
      null,
      "already shown",
    );
  });
  // @relation(US-303-AC2, scope=range_end)
});
// @relation(US-303, scope=range_end)
