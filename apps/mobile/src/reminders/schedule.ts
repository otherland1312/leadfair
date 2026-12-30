// @relation(US-303-AC2, scope=file)
// Local reminders: "Remind me at 13:00" and the first app open of the next day, only while
// conversations still miss answers. Pure decision logic with injected time; `useReminders` (React) runs it
// on a timer, on app start and on every return to the foreground. Node-tested (schedule.test.ts).
import { dayKey } from "./day.ts";

/** Quiet-slot choices offered in Settings ("HH:MM", local time); null = off. */
export const REMINDER_TIMES = ["12:00", "13:00", "15:00", "17:30"] as const;
export const DEFAULT_REMINDER_TIME = "13:00";

export interface ReminderState {
  /** "HH:MM" or null (off) */
  time: string | null;
  /** ISO time the last reminder showed */
  lastFired: string | null;
  /** local day of the last app open (the morning reminder fires on the first open of a new day) */
  lastOpenDay: string | null;
}

export type ReminderKind = "time" | "morning";

export function parseTime(time: string | null | undefined): { h: number; m: number } | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time ?? "");
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? { h, m: min } : null;
}

/** Today's reminder instant (local time), or null when off. */
export function todayAt(now: number, time: string | null): number | null {
  const p = parseTime(time);
  if (!p) return null;
  const d = new Date(now);
  d.setHours(p.h, p.m, 0, 0);
  return d.getTime();
}

/**
 * Which reminder is due now, if any. `opening`: this check runs because the app was just opened or came
 * back to the foreground (only then can the morning reminder fire). Nothing fires without open work.
 */
export function dueReminder(now: number, s: ReminderState, open: number, opening: boolean): ReminderKind | null {
  if (open <= 0) return null;
  const today = dayKey(now);
  const firedToday = s.lastFired ? dayKey(s.lastFired) === today : false;
  if (opening && s.lastOpenDay && s.lastOpenDay !== today && !firedToday) return "morning";
  const at = todayAt(now, s.time);
  if (at !== null && now >= at && !(s.lastFired && Date.parse(s.lastFired) >= at)) return "time";
  return null;
}

/** Milliseconds until today's reminder time (for a timer while the app is open), or null if passed/off. */
export function msUntil(now: number, time: string | null): number | null {
  const at = todayAt(now, time);
  return at !== null && at > now ? at - now : null;
}

/** The state after a reminder showed / the app was opened. */
export const fired = (s: ReminderState, now: number): ReminderState => ({
  ...s,
  lastFired: new Date(now).toISOString(),
  lastOpenDay: dayKey(now),
});
export const opened = (s: ReminderState, now: number): ReminderState => ({ ...s, lastOpenDay: dayKey(now) });

// @relation(US-303-AC2, scope=range_start)
/**
 * When the OS notification for today's reminder should go
 * off: today's reminder time while it lies ahead and work is open; otherwise none (the morning reminder
 * fires on the next app open, which needs no OS notification).
 */
export function osReminderAt(
  now: number,
  time: string | null,
  open: number,
  s: Pick<ReminderState, "lastFired"> = { lastFired: null },
): number | null {
  if (open <= 0) return null;
  const at = todayAt(now, time);
  if (at === null || at <= now) return null;
  if (s.lastFired && Date.parse(s.lastFired) >= at) return null;
  return at;
}
// @relation(US-303-AC2, scope=range_end)
