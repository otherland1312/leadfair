// Toast v2 timing (toast.md v0.2): how long a toast stays, from tokens. Pure: node-tested.
export type ToastKind = "capture" | "success" | "info" | "warning" | "error";

export interface ToastTimingTokens {
  motion: { duration: { toast: number; undoWindow: number } };
  timing: { ratingExtend: number };
}

/** ms until auto-dismiss; null = stays until dismissed or acted on (warning, error). */
export function toastDuration(kind: ToastKind, hasUndo: boolean, t: ToastTimingTokens): number | null {
  if (kind === "warning" || kind === "error") return null;
  if (kind === "capture" && hasUndo) return t.motion.duration.undoWindow;
  return t.motion.duration.toast;
}

/** New deadline after an interaction inside the toast (rating/type tap): never shorter than before. */
export function extendDeadline(deadline: number, now: number, t: ToastTimingTokens): number {
  return Math.max(deadline, now) + t.timing.ratingExtend;
}

// ---------------------------------------------------------------- toast queue with hold

/** One toast as shown: its model plus the slot content bound to it (e.g. the rating/type of *its* lead). */
export interface ToastEntry<T = unknown> {
  id: string;
  kind: ToastKind;
  hasUndo: boolean;
  payload: T;
}

export interface ToastQueueState<T = unknown> {
  current: ToastEntry<T> | null;
  /** next toast, shown when the hold is released (only the latest is kept: the booth needs the newest capture) */
  next: ToastEntry<T> | null;
  /** open sheets / interactions inside the current toast; while > 0 it never times out and is never replaced */
  holds: number;
  /** ms epoch; null = stays until dismissed (warning, error, screen reader on) */
  deadline: number | null;
}

export const emptyQueue = <T>(): ToastQueueState<T> => ({ current: null, next: null, holds: 0, deadline: null });

export type ToastEvent<T> =
  | { type: "show"; entry: ToastEntry<T> | null; now: number; screenReader?: boolean }
  | { type: "hold" }
  | { type: "release"; now: number; screenReader?: boolean }
  | { type: "extend"; now: number }
  | { type: "tick"; now: number; screenReader?: boolean }
  | { type: "dismiss"; now: number; screenReader?: boolean };

const deadlineFor = <T>(e: ToastEntry<T>, now: number, t: ToastTimingTokens, sr?: boolean): number | null => {
  if (sr) return null; // WCAG 2.2.1: with a screen reader the toast stays until dismissed or replaced
  const ms = toastDuration(e.kind, e.hasUndo, t);
  return ms === null ? null : now + ms;
};

/**
 * Pure reducer behind Toast v2.
 * - same id again = an update in place (e.g. confirmed name): keeps the deadline, never shortens it;
 * - a new id while held (a sheet is open) is queued: the held toast and its slots stay bound to their lead;
 * - release shows the queued toast, or gives the current one `timing.rating-extend` more;
 * - extend (rating/type tap) never shortens.
 */
export function toastReducer<T>(s: ToastQueueState<T>, ev: ToastEvent<T>, t: ToastTimingTokens): ToastQueueState<T> {
  switch (ev.type) {
    case "show": {
      if (!ev.entry) return s.holds > 0 ? { ...s, next: null } : emptyQueue();
      if (s.current && s.current.id === ev.entry.id) return { ...s, current: ev.entry };
      if (s.holds > 0) return { ...s, next: ev.entry };
      return { current: ev.entry, next: null, holds: 0, deadline: deadlineFor(ev.entry, ev.now, t, ev.screenReader) };
    }
    case "hold":
      return s.current ? { ...s, holds: s.holds + 1 } : s;
    case "release": {
      const holds = Math.max(0, s.holds - 1);
      if (holds > 0) return { ...s, holds };
      if (s.next)
        return { current: s.next, next: null, holds: 0, deadline: deadlineFor(s.next, ev.now, t, ev.screenReader) };
      return { ...s, holds: 0, deadline: s.deadline === null ? null : extendDeadline(s.deadline, ev.now, t) };
    }
    case "extend":
      return s.deadline === null ? s : { ...s, deadline: extendDeadline(s.deadline, ev.now, t) };
    case "tick":
      if (s.holds > 0 || s.deadline === null || ev.now < s.deadline) return s;
      return s.next
        ? { current: s.next, next: null, holds: 0, deadline: deadlineFor(s.next, ev.now, t, ev.screenReader) }
        : emptyQueue();
    case "dismiss":
      return s.next
        ? { current: s.next, next: null, holds: 0, deadline: deadlineFor(s.next, ev.now, t, ev.screenReader) }
        : emptyQueue();
  }
}

// ---------------------------------------------------------------- fixed toast height

export type ToastLine = "title" | "name" | "sub" | "row" | "hint";
/**
 * The lines a toast lays out. A capture toast with a rating/type row reserves its FINAL height from the first frame:
 * the name line, the sub (company) line and the hint row are always there (empty until filled), each one line high,
 * so the A/B/C row and Undo never move under the thumb while the name, the company or the colleague label arrive.
 */
export function toastLines(
  m: { kind: ToastKind; name?: unknown; sub?: string },
  o: { row: boolean; hint: boolean; reserveHint: boolean; fixed?: boolean },
): ToastLine[] {
  // a lead's capture toast (row slots, or the host says so: the camera's toast has no row since D27) keeps one height
  const fixed = m.kind === "capture" && (o.row || !!o.fixed);
  const lines: ToastLine[] = ["title"];
  if (m.name || fixed) lines.push("name");
  if (m.sub || fixed) lines.push("sub");
  if (o.row) lines.push("row");
  if (o.hint || o.reserveHint || fixed) lines.push("hint");
  return lines;
}
