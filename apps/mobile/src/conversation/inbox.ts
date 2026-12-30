// @relation(US-417, scope=file)
// D30 notification trigger logic (pure; unit-tested in inbox.test.ts). The phone learns of a hand-over from the
// team view (sync contract 1.6: handed_by_*, handed_at on `team_conversations`) and decides here:
//   - only hand-overs TO me (owner = my user id) BY someone else (never my own change);
//   - each hand-over (conversation + hand-over time) is notified once, whatever the number of re-syncs, re-renders
//     or app starts (the notified keys are kept in local_kv);
//   - nothing older than the first start of this watcher for this login is notified (a fresh install does not
//     replay yesterday), the in-app "Handed to you" entry looks back 12 h further;
//   - several conversations handed in one step by one person (one hand-over time) give ONE summary
//     notification, not one per conversation;
//   - the "Handed to you" entry stays until the conversation is opened (the opened keys are kept too).

export interface HandedRow {
  id: string;
  person_name: string | null;
  company: string | null;
  owner_user_id: string | null;
  handed_by_user_id: string | null;
  handed_by_label: string | null;
  handed_at: string | null;
  handover_note_id: string | null;
}

export interface InboxState {
  /** ms: the first time this login's watcher ran on this phone */
  baseline: number;
  /** `${id}@${handed_at}` already notified */
  notified: string[];
  /** `${id}@${handed_at}` opened since */
  opened: string[];
}

/** Synced timestamps come as "2026-11-30 17:16:48.938Z" (space, not "T"): parse both forms. */
export const ts = (v: string | null | undefined): number =>
  v ? Date.parse(v.includes("T") ? v : v.replace(" ", "T")) : Number.NaN;

export const INBOX_LOOKBACK_MS = 12 * 3_600_000;
const KEEP_MS = 14 * 86_400_000;

export const keyOf = (r: Pick<HandedRow, "id" | "handed_at">) => `${r.id}@${r.handed_at ?? ""}`;
const at = (r: HandedRow) => ts(r.handed_at);

export function handedToMe(rows: readonly HandedRow[], me: { userId: string | null }): HandedRow[] {
  if (!me.userId) return [];
  return rows.filter(
    (r) => r.owner_user_id === me.userId && r.handed_at && Number.isFinite(at(r)) && r.handed_by_user_id !== me.userId,
  );
}

/** The list's "Handed to you" entries: handed to me, not opened since, newest first. */
export function inboxOf(rows: readonly HandedRow[], me: { userId: string | null }, s: InboxState): HandedRow[] {
  const opened = new Set(s.opened);
  return handedToMe(rows, me)
    .filter((r) => at(r) >= s.baseline - INBOX_LOOKBACK_MS && !opened.has(keyOf(r)))
    .sort((a, b) => at(b) - at(a));
}

export type HandoverNotice =
  | { kind: "single"; by: string | null; row: HandedRow; keys: string[] }
  | { kind: "summary"; by: string | null; count: number; rows: HandedRow[]; keys: string[] };

/** What to notify now: new hand-overs to me since the baseline, grouped per hander and hand-over time. */
export function noticesOf(rows: readonly HandedRow[], me: { userId: string | null }, s: InboxState): HandoverNotice[] {
  const done = new Set(s.notified);
  const fresh = handedToMe(rows, me).filter((r) => at(r) >= s.baseline && !done.has(keyOf(r)));
  const groups = new Map<string, HandedRow[]>();
  for (const r of fresh) {
    const g = `${r.handed_by_user_id ?? r.handed_by_label ?? ""}|${r.handed_at}`;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  return [...groups.values()].map((g) =>
    g.length === 1
      ? { kind: "single", by: g[0]!.handed_by_label, row: g[0]!, keys: [keyOf(g[0]!)] }
      : { kind: "summary", by: g[0]!.handed_by_label, count: g.length, rows: g, keys: g.map(keyOf) },
  );
}

/** The state after notifying / opening; keys older than 14 days are dropped. */
export function remember(
  s: InboxState,
  o: { notified?: readonly string[]; opened?: readonly string[] },
  now: number,
): InboxState {
  const fresh = (k: string) => {
    const t = ts(k.slice(k.indexOf("@") + 1));
    return !Number.isFinite(t) || t >= now - KEEP_MS;
  };
  return {
    baseline: s.baseline,
    notified: [...new Set([...s.notified, ...(o.notified ?? [])])].filter(fresh),
    opened: [...new Set([...s.opened, ...(o.opened ?? [])])].filter(fresh),
  };
}

export function parseState(raw: string | null | undefined, now: number): InboxState {
  try {
    const v = JSON.parse(raw ?? "null") as Partial<InboxState> | null;
    if (v && typeof v.baseline === "number")
      return {
        baseline: v.baseline,
        notified: Array.isArray(v.notified) ? v.notified : [],
        opened: Array.isArray(v.opened) ? v.opened : [],
      };
  } catch {
    // a broken value starts afresh
  }
  return { baseline: now, notified: [], opened: [] };
}

/** "jonas.weber@demo.test" -> "Jonas Weber" (labels without a display name are e-mails); names stay as they are. */
export function prettyName(v: string | null | undefined): string {
  const s = (v ?? "").trim();
  const m = /^([^@\s]+)@/.exec(s);
  if (!m) return s;
  return m[1]!
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(" ");
}

/** The notification's text: title "Nora handed you a conversation", body "name · company · note". */
export function noticeText(
  n: HandoverNotice,
  o: {
    note: (id: string | null) => string | null;
    tr: (
      k: "handover.notify.title" | "handover.notify.summary" | "handover.notify.someone" | "conversation.visitor",
      p?: Record<string, string | number>,
    ) => string;
  },
): { title: string; body: string; url: string } {
  const by = prettyName(n.by) || o.tr("handover.notify.someone");
  if (n.kind === "summary") {
    // the lock screen names companies, never visitors
    const names = [...new Set(n.rows.map((r) => r.company).filter(Boolean))].slice(0, 3).join(", ");
    return { title: o.tr("handover.notify.summary", { name: by, n: n.count }), body: names, url: "/(tabs)?handed=1" };
  }
  const r = n.row;
  const body = [r.person_name ?? o.tr("conversation.visitor"), r.company, o.note(r.handover_note_id)]
    .filter(Boolean)
    .join(" · ");
  return { title: o.tr("handover.notify.title", { name: by }), body, url: `/conversation/${r.id}` };
}

// ---------------------------------------------------------------- mentions and help requests
// Same rules as hand-overs: only mine, never my own action, once per item (keys in the same state), no replay
// before the baseline. Keys carry the item's time after "@" so they are pruned like hand-over keys.

// @relation(US-246, US-247, scope=range_start)
export interface MentionRow {
  id: string;
  lead_id: string;
  author_user_id: string | null;
  author_label: string | null;
  body: string;
  mentions: string | null;
  created_at: string;
}
// @relation(US-246, US-247, scope=range_end)

export const mentionKey = (r: Pick<MentionRow, "id" | "created_at">) => `m:${r.id}@${r.created_at}`;

function ids(v: string | null): string[] {
  try {
    const a = JSON.parse(v ?? "[]") as unknown;
    return Array.isArray(a) ? a.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** Entries that mention me, written by someone else. */
export function mentionsOfMe(rows: readonly MentionRow[], me: { userId: string | null }): MentionRow[] {
  if (!me.userId) return [];
  return rows.filter((r) => r.author_user_id !== me.userId && ids(r.mentions).includes(me.userId!));
}

/** New mentions to notify (one per entry; an edit keeps the entry id and its creation time: no second notification). */
export function mentionNotices(
  rows: readonly MentionRow[],
  me: { userId: string | null },
  s: InboxState,
): MentionRow[] {
  const done = new Set(s.notified);
  return mentionsOfMe(rows, me).filter((r) => ts(r.created_at) >= s.baseline && !done.has(mentionKey(r)));
}

/** "Mentioned you" entries until the conversation is opened from them. */
export function mentionInbox(rows: readonly MentionRow[], me: { userId: string | null }, s: InboxState): MentionRow[] {
  const opened = new Set(s.opened);
  return mentionsOfMe(rows, me)
    .filter((r) => ts(r.created_at) >= s.baseline - INBOX_LOOKBACK_MS && !opened.has(mentionKey(r)))
    .sort((a, b) => ts(b.created_at) - ts(a.created_at));
}

export interface HelpRow {
  id: string;
  event_id: string;
  lead_id: string | null;
  requester_user_id: string | null;
  requester_label: string | null;
  topic: string | null;
  targets: string | null;
  created_at: string;
  expires_at: string;
  answered_by_user_id: string | null;
  answered_by_label: string | null;
  answered_at: string | null;
}

export const helpKey = (r: Pick<HelpRow, "id" | "created_at">) => `h:${r.id}@${r.created_at}`;
export const answerKey = (r: Pick<HelpRow, "id" | "created_at">) => `a:${r.id}@${r.created_at}`;

/** Requests I can answer now: someone else's, open (no answer yet), not expired, to me or to everyone on duty. */
export function openHelpForMe(rows: readonly HelpRow[], me: { userId: string | null }, now: number): HelpRow[] {
  if (!me.userId) return [];
  return rows
    .filter(
      (r) =>
        r.requester_user_id !== me.userId &&
        !r.answered_at &&
        ts(r.expires_at) > now &&
        (r.targets === null || ids(r.targets).includes(me.userId!)),
    )
    .sort((a, b) => ts(b.created_at) - ts(a.created_at));
}

export function helpNotices(
  rows: readonly HelpRow[],
  me: { userId: string | null },
  s: InboxState,
  now: number,
): HelpRow[] {
  const done = new Set(s.notified);
  return openHelpForMe(rows, me, now).filter((r) => ts(r.created_at) >= s.baseline - 60_000 && !done.has(helpKey(r)));
}

/** My requests someone answered ("Jonas is on the way"), not told yet. */
export function answeredForMe(rows: readonly HelpRow[], me: { userId: string | null }, s: InboxState): HelpRow[] {
  if (!me.userId) return [];
  const done = new Set(s.notified);
  return rows.filter(
    (r) =>
      r.requester_user_id === me.userId &&
      r.answered_at &&
      r.answered_by_user_id !== me.userId &&
      !done.has(answerKey(r)),
  );
}

/** My open requests (the sender's "waiting" line; "not sent yet" comes from the upload queue). */
export function myOpenHelp(rows: readonly HelpRow[], me: { userId: string | null }, now: number): HelpRow[] {
  if (!me.userId) return [];
  return rows.filter((r) => r.requester_user_id === me.userId && ts(r.expires_at) > now && !r.answered_at);
}
