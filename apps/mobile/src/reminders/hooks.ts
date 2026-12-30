// React glue for the booth-day screens (list, lead, settings): online state, capture bookkeeping (provisional
// names, card thumbnails: `CardCapture.thumbnail(ref)`), the reminder state machine (schedule.ts) and a
// tiny store for "Lead deleted · Undo" across screens.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useFocusEffect, useNavigation } from "expo-router";
import NetInfo from "@react-native-community/netinfo";
import { useQuery } from "@powersync/react-native";
import { BannerTracker, kvGet, kvSet, type LeadListItem, type LeadRepo } from "@leadfair/capture-core";
import { PendingDeletes } from "./undo-delete";
import { CardCapture } from "../../modules/card-capture";
import { useSession } from "../session";
import { useLeadList, useParked } from "../hooks";
import { issueOrigin, parkedCauses } from "../session/issues";
import { useTheme } from "../theme";
import { verdict, type Verdict } from "./day";
import {
  DEFAULT_REMINDER_TIME,
  dueReminder,
  fired,
  msUntil,
  opened,
  type ReminderKind,
  type ReminderState,
} from "./schedule";

// ONE network source for the whole app (list, Settings, verdict), subscribed once at start,
// so a screen opened while offline never starts from a fresh "not measured yet = online" state
let netOnline = true;
const netListeners = new Set<() => void>();
NetInfo.addEventListener((n) => {
  const on = n.isConnected !== false && n.isInternetReachable !== false;
  if (on === netOnline) return;
  netOnline = on;
  for (const l of netListeners) l();
});
const subscribeNet = (l: () => void) => {
  netListeners.add(l);
  return () => void netListeners.delete(l);
};

/** Online = connected and not known to be unreachable (null = not measured yet = online, no false alarm). */
export function useOnline(): boolean {
  return useSyncExternalStore(subscribeNet, () => netOnline);
}

export interface CaptureMetaLite {
  id: string;
  provisional: string | null;
  image_uri: string | null;
}

/** capture_meta rows of the event's leads (one query for the whole list). */
export function useCaptureMeta(eventId: string | null): Map<string, CaptureMetaLite> {
  const { data } = useQuery<CaptureMetaLite>(
    "SELECT m.id AS id, m.provisional AS provisional, m.image_uri AS image_uri FROM capture_meta m JOIN leads l ON l.id = m.id WHERE l.event_id = ?",
    [eventId ?? ""],
  );
  return useMemo(() => new Map(data.map((m) => [m.id, m])), [data]);
}

/** Decrypted thumbnails in memory only, at most THUMB_MAX (LRU), dropped on sign-out / wipe. */
const THUMB_MAX = 60;
const thumbCache = new Map<string, string | null>();
const cacheThumb = (ref: string, uri: string) => {
  thumbCache.delete(ref);
  thumbCache.set(ref, uri);
  while (thumbCache.size > THUMB_MAX) thumbCache.delete(thumbCache.keys().next().value!);
};
export const clearThumbs = () => thumbCache.clear();

/** The cropped card's thumbnail (decrypted natively, data URI), else the lead's own card image, else null. */
export function useThumb(ref: string | null | undefined, fallback?: string | null): string | null {
  const [uri, setUri] = useState<string | null>(() => (ref && thumbCache.has(ref) ? thumbCache.get(ref)! : null));
  useEffect(() => {
    if (!ref) return;
    if (thumbCache.has(ref)) {
      setUri(thumbCache.get(ref)!);
      return;
    }
    let live = true;
    let p: Promise<string | null>;
    try {
      p = CardCapture.thumbnail(ref);
    } catch {
      p = Promise.resolve(null);
    }
    // only a real image is cached: right after a capture the thumbnail may not exist yet
    p.then((u) => {
      if (u) cacheThumb(ref, u);
      if (live) setUri(u ?? null);
    }).catch(() => {});
    return () => {
      live = false;
    };
  }, [ref]);
  return uri ?? (fallback?.startsWith("data:image/") ? fallback : null);
}

// ---------------------------------------------------------------- reminders

// @relation(US-303-AC2, scope=range_start)
const K_TIME = "reminder_time"; // "HH:MM" | "off"
// @relation(US-303-AC2, scope=range_end)
const K_LAST = "reminder_last";
const K_OPEN = "reminder_open_day";
const timeListeners = new Set<(t: string | null) => void>();

/** Settings side: the chosen quiet time (null = off). */
export function useReminderTime(): [string | null, (t: string | null) => void, boolean] {
  const { local } = useSession();
  const [time, setTime] = useState<string | null>(DEFAULT_REMINDER_TIME);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    if (!local) return;
    void kvGet(local, K_TIME).then((v) => {
      setTime(v === "off" ? null : (v ?? DEFAULT_REMINDER_TIME));
      setLoaded(true);
    });
    const l = (t: string | null) => setTime(t);
    timeListeners.add(l);
    return () => {
      timeListeners.delete(l);
    };
  }, [local]);
  const set = useCallback(
    (t: string | null) => {
      setTime(t);
      for (const l of timeListeners) l(t);
      if (local) void kvSet(local, K_TIME, t ?? "off");
    },
    [local],
  );
  return [time, set, loaded];
}

/**
 * List side: decides on mount (= app open), on every return to the foreground and at the quiet time whether a
 * reminder is due for `open` conversations; `due` stays set until `seen()` is called.
 */
export function useReminders(open: number, ready: boolean): { due: ReminderKind | null; seen: () => void } {
  const { local } = useSession();
  const [time, , timeLoaded] = useReminderTime();
  const [due, setDue] = useState<ReminderKind | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const state = useRef<ReminderState | null>(null);

  const check = useCallback(
    async (opening: boolean) => {
      if (!local) return;
      const s: ReminderState = state.current ?? {
        time,
        lastFired: await kvGet(local, K_LAST),
        lastOpenDay: await kvGet(local, K_OPEN),
      };
      s.time = time;
      const now = Date.now();
      const kind = dueReminder(now, s, openRef.current, opening);
      let next = opening ? opened(s, now) : s;
      if (kind) {
        next = fired(next, now);
        setDue(kind);
      }
      state.current = next;
      await kvSet(local, K_LAST, next.lastFired);
      await kvSet(local, K_OPEN, next.lastOpenDay);
    },
    [local, time],
  );

  // the first check after start is an app open; only once the list has loaded (else the open count is 0 and
  // the morning reminder would be spent on an empty list)
  const started = useRef(false);
  useEffect(() => {
    // never before the stored time ("Off") is loaded
    if (started.current || !local || !ready || !timeLoaded) return;
    started.current = true;
    void check(true);
  }, [local, ready, timeLoaded, check]);
  useEffect(() => {
    const sub = AppState.addEventListener("change", (s) => s === "active" && void check(true));
    return () => sub.remove();
  }, [check]);
  useEffect(() => {
    const ms = timeLoaded ? msUntil(Date.now(), time) : null;
    if (ms === null) return;
    const h = setTimeout(() => void check(false), ms + 500);
    return () => clearTimeout(h);
  }, [time, timeLoaded, check]);

  return { due, seen: useCallback(() => setDue(null), []) };
}

// ---------------------------------------------------------------- "Lead deleted · Undo" across screens

type Deleted = { id: string; at: number; undoable: boolean };
let lastDeleted: Deleted | null = null;
const deletedListeners = new Set<(d: Deleted | null) => void>();

/** The lead screen deletes and goes back; the list shows the undo toast (5 s, only for leads not yet sent). */
export function announceDeleted(id: string, undoable: boolean) {
  lastDeleted = { id, at: Date.now(), undoable };
  for (const l of deletedListeners) l(lastDeleted);
}

export function useDeleted(): [Deleted | null, () => void] {
  const [d, setD] = useState<Deleted | null>(lastDeleted);
  useEffect(() => {
    deletedListeners.add(setD);
    return () => {
      deletedListeners.delete(setD);
    };
  }, []);
  return [
    d,
    useCallback(() => {
      lastDeleted = null;
      setD(null);
    }, []),
  ];
}

// ---------------------------------------------------------------- one verdict for list and Settings

let sharedTracker: BannerTracker | null = null;
/** Offline only after timing.offline-debounce (no flicker on hall Wi-Fi hand-overs), as the banner did. */
function useSteadyOnline(online: boolean): boolean {
  const t = useTheme();
  // one debounce for every screen (Settings opened 1 s after going offline shares the list's 3-s clock)
  const tracker = (sharedTracker ??= new BannerTracker({
    offlineDelayMs: t.timing.offlineDebounce,
    onlineShowMs: t.timing.bannerOnline,
  }));
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, []);
  return useMemo(
    () => tracker.update({ online, unsent: 0, uploading: false, needsYou: 0 }, now).kind !== "offline",
    [tracker, online, now],
  );
}

/** The event's list items incl. the leads the server refused for good, the debounced network and a minute tick. */
export function useBoothDay(eventId: string | null): {
  items: LeadListItem[];
  v: Verdict;
  online: boolean;
  loaded: boolean;
  parkedIds: Set<string>;
  sets: ReturnType<typeof useLeadList>["sets"];
  parked: ReturnType<typeof useParked>;
} {
  const { items: live, sets, loaded } = useLeadList(eventId);
  const parked = useParked(eventId);
  const parkedIds = useMemo(() => new Set(parked.map((p) => p.leadId)), [parked]);
  // a lead the phone parked by itself (session ended / no connection) is on this phone, not refused by the server
  const items = useMemo<LeadListItem[]>(
    () => [
      ...parked.map((p) =>
        issueOrigin(p.code, p.reason) === "server"
          ? { row: p.row, status: "error" as const, missing: 0, needsYou: true }
          : {
              row: p.row,
              status: p.row.completed_at ? ("queued" as const) : ("local" as const),
              missing: 0,
              needsYou: false,
            },
      ),
      ...live.filter((i) => !parkedIds.has(i.row.id)),
    ],
    [parked, parkedIds, live],
  );
  const online = useSteadyOnline(useOnline());
  const [minute, setMinute] = useState(Date.now());
  useEffect(() => {
    const h = setInterval(() => setMinute(Date.now()), 60_000);
    return () => clearInterval(h);
  }, []);
  // @relation(US-331-AC3, scope=range_start)
  // What the phone holds back itself (sign in again / no connection) is named, never "refused"
  const parkedBy = useMemo(
    () =>
      parkedCauses([
        ...sets.parkedHere.values(),
        ...parked.map((p) => ({ lead_id: p.leadId, code: p.code, reason: p.reason })),
      ]),
    [sets.parkedHere, parked],
  );
  // @relation(US-331-AC3, scope=range_end)
  const v = useMemo(
    () => verdict(items, { now: Math.max(minute, Date.now()), online, parked: parkedBy }),
    [items, minute, online, parkedBy],
  );
  return { items, v, online, loaded, parkedIds, sets, parked };
}

// ---------------------------------------------------------------- open "Unfinished" from inside the app

let unfinishedWanted: false | "sheet" | "docked" = false;
const unfinishedListeners = new Set<() => void>();
// @relation(US-211-AC1, scope=range_start)
/**
 * Ask the Leads list to open the Unfinished sheet (reminders: the sheet) or, from the camera's "Done"
 * , the same list docked above the tab bar (no scrim, the list and the tab
 * bar stay usable). No deep-link parameter.
 */
export function requestUnfinished(how: "sheet" | "docked" = "sheet") {
  unfinishedWanted = how;
  for (const l of unfinishedListeners) l();
}
// @relation(US-211-AC1, scope=range_end)
export function useUnfinishedRequest(open: (how: "sheet" | "docked") => void) {
  const ref = useRef(open);
  ref.current = open;
  // only a FOCUSED list takes the request. From the camera the list underneath is not focused, and the
  // navigation back may replace it with a new instance (deep-linked camera): that one takes it on focus.
  const navigation = useNavigation();
  const take = useCallback(() => {
    if (!unfinishedWanted || !navigation.isFocused()) return;
    const how = unfinishedWanted;
    unfinishedWanted = false;
    ref.current(how);
  }, [navigation]);
  useFocusEffect(take);
  useEffect(() => {
    unfinishedListeners.add(take);
    return () => {
      unfinishedListeners.delete(take);
    };
  }, [take]);
}

// ---------------------------------------------------------------- "No scan" marker

/** Local marker of a no-scan conversation (until the sync contract carries one). */
export const noScanKey = (leadId: string) => `noscan:${leadId}`;
export function useNoScanIds(): Set<string> {
  const { data } = useQuery<{ id: string }>("SELECT id FROM local_kv WHERE id LIKE 'noscan:%'");
  return useMemo(() => new Set(data.map((r) => r.id.slice(7))), [data]);
}

// ---------------------------------------------------------------- delete with a real Undo

const pendingByRepo = new WeakMap<LeadRepo, PendingDeletes>();
/** The repo's pending deletes (tombstone written after the undo window; committed at once when the app goes to the background). */
export function pendingDeletes(repo: LeadRepo, ms: number): PendingDeletes {
  let p = pendingByRepo.get(repo);
  if (!p) {
    p = new PendingDeletes((id) => repo.discard(id), ms);
    pendingByRepo.set(repo, p);
    const mine = p;
    AppState.addEventListener("change", (st) => st !== "active" && mine.flush());
  }
  return p;
}
/** Ids hidden from the list while their delete can still be undone. */
export function usePendingDeleteIds(): Set<string> {
  const { repo } = useSession();
  const t = useTheme();
  const p = repo ? pendingDeletes(repo, t.motion.duration.undoWindow) : null;
  const [ids, setIds] = useState<Set<string>>(() => p?.ids() ?? new Set());
  useEffect(() => {
    if (!p) return;
    setIds(p.ids());
    return p.subscribe(() => setIds(p.ids()));
  }, [p]);
  return ids;
}

// ---------------------------------------------------------------- badge IDs the service cannot resolve

const NF = "badgenf:";
// @relation(US-201-AC2, US-116, scope=range_start)
/**
 * Badge scans the badge service answered "not found" for: the server knows (`badge_scan.status`),
 * so while online the phone asks for its own scans of this event (`GET /api/badge-scans`, own leads only) whenever a
 * badge lead still has no name, and remembers the answer in `local_kv` (offline the row keeps saying it).
 */
export function useBadgeNotFound(eventId: string | null, items: readonly LeadListItem[]): Set<string> {
  const s = useSession();
  const online = useOnline();
  const { data } = useQuery<{ id: string }>(`SELECT id FROM local_kv WHERE id LIKE '${NF}%'`);
  const known = useMemo(() => new Set(data.map((r) => r.id.slice(NF.length))), [data]);
  const waiting = items.filter(
    (i) =>
      i.row.source === "badge" && !i.row.first_name && !i.row.last_name && !i.row.deleted_at && !known.has(i.row.id),
  ).length;
  useEffect(() => {
    if (!eventId || !online || !s.api || !s.local || waiting === 0) return;
    let live = true;
    const ask = async () => {
      const scans = await s
        .api!.get<{ leadId: string; status: string }[]>(`/api/badge-scans?event=${eventId}`)
        .catch(() => null);
      if (!live || !scans) return;
      for (const x of scans)
        if (x.status === "not_found") await kvSet(s.local!, `${NF}${x.leadId}`, "1").catch(() => {});
    };
    void ask();
    const h = setInterval(() => void ask(), 15_000);
    return () => {
      live = false;
      clearInterval(h);
    };
  }, [eventId, online, s.api, s.local, waiting]);
  // a name typed (or found later) ends it
  return useMemo(
    () =>
      new Set(items.filter((i) => known.has(i.row.id) && !i.row.first_name && !i.row.last_name).map((i) => i.row.id)),
    [items, known],
  );
}
// @relation(US-201-AC2, US-116, scope=range_end)
