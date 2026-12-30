// @relation(US-210a, scope=file)
// Note log presentation model, shared by the phone and the console so both show the same runs:
// append-only entries per conversation, shown as chat runs. Pure: node-tested (apps/mobile model tests).

export interface NoteEntry {
  id: string;
  authorId: string;
  authorName: string;
  body: string;
  /** ISO time of writing (device clock) */
  at: string;
  /** hybrid logical clock of the entry's *creation* (not of its last edit); orders concurrent offline entries */
  hlc?: string;
  /** written on this phone, not yet confirmed by the server */
  pending?: boolean;
  editedAt?: string | null;
  deletedAt?: string | null;
}

export interface NoteBubbleModel {
  entry: NoteEntry;
  own: boolean;
  /** first bubble of a run by the same author: show initials + name */
  firstOfRun: boolean;
  /** last bubble of a run: show the time under it */
  lastOfRun: boolean;
}

/** A run breaks when the author changes or more than this passes between two entries. */
export const RUN_GAP_MS = 5 * 60_000;

/**
 * Time order, deleted entries dropped, grouped into runs. By creation HLC when *every* entry has one, else by
 * wall time; never a mix of the two clocks. Ties by author, then id.
 */
export function noteRuns(entries: NoteEntry[], meId: string): NoteBubbleModel[] {
  const live = entries.filter((e) => !e.deletedAt);
  const byHlc = live.length > 0 && live.every((e) => !!e.hlc);
  live.sort(
    (a, b) => (byHlc ? cmp(a.hlc!, b.hlc!) : 0) || cmp(a.at, b.at) || cmp(a.authorId, b.authorId) || cmp(a.id, b.id),
  );
  return live.map((entry, i) => {
    const prev = live[i - 1];
    const next = live[i + 1];
    const breaksBefore = !prev || prev.authorId !== entry.authorId || gap(prev, entry) > RUN_GAP_MS;
    const breaksAfter = !next || next.authorId !== entry.authorId || gap(entry, next) > RUN_GAP_MS;
    return { entry, own: entry.authorId === meId, firstOfRun: breaksBefore, lastOfRun: breaksAfter };
  });
}

/** Initials for the avatar: "Jonas Weber" -> "JW"; one name -> first two letters. */
export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "?";
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts.at(-1)![0]!).toUpperCase();
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const gap = (a: NoteEntry, b: NoteEntry) => Math.abs(Date.parse(b.at) - Date.parse(a.at));
