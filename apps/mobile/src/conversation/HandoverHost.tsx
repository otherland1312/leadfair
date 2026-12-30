// @relation(US-417, US-249, US-210, scope=file)
// D30: the new owner's side of a hand-over. Mounted once at the root (like ReminderHost): watches the team view for
// conversations handed TO me (sync contract 1.6), and
//   - shows ONE local notification per hand-over (one summary for a bulk hand-over) while the app runs or
//     is in the background, only if the OS permission is already granted (asked only from Settings); without
//     it the in-app entry is all;
//   - keeps "Handed to you" entries until the conversation is opened (useHandedToMe, the list's section).
// D36: a phone whose app was swiped away gets the same item as a remote push (FCM / APNs) from the
// server; the local notification here uses the server's collapse key as its identifier, so the OS keeps one of the
// two, and with the app running the remote push is not presented (push/usePush.ts). usePush() also registers the
// push token and routes taps on pushes; useAccountCache() keeps the offline top-account cache.
// State per login in local_kv (`handover.inbox:<user id>`): baseline, notified keys, opened keys (inbox.ts).
// The live-sync notification honours the push switches, is not posted when the same item's push was shown or
// opened already or the conversation is open, says what the push says (company first, the colleague's first
// name, no visitor name or note text on the lock screen), uses the kind's Android channel, and goes away when the
// item is opened, answered or expired.
import { useEffect, useMemo, useRef, useState } from "react";
import { LogBox, Platform } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@powersync/react-native";
import { kvSet, type LocalTx } from "@leadfair/capture-core";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { useMe } from "./hooks";
import {
  answeredForMe,
  answerKey,
  helpKey,
  helpNotices,
  inboxOf,
  keyOf,
  ts,
  mentionInbox,
  mentionKey,
  mentionNotices,
  noticesOf,
  noticeText,
  parseState,
  remember,
  type HandedRow,
  type HelpRow,
  type InboxState,
  type MentionRow,
} from "./inbox";
import { HelpBanner } from "./HelpBanner";
import { setScreenOverlay } from "../components/Screen";
import { memberPhotoFile } from "../photos/store";
import type { MemberRef } from "../photos/model";
import { usePush, remotePresentation, pushSeen } from "../push/usePush";
import {
  handoverCollapseKey,
  helpCollapseKey,
  isMuted,
  localText,
  mentionCollapseKey,
  parsePrefs,
  prefsKey,
} from "../push/model";
import { useColleagueName } from "../push/names";
import { useAccountCache } from "../accounts/useAccountCache";

type N = typeof import("expo-notifications");
let mod: Promise<N | null> | null = null;
const load = () => (mod ??= import("expo-notifications").then((m) => m as N).catch(() => null));

const stateKey = (userId: string) => `handover.inbox:${userId}`;
/** the conversation on screen now (its items need no OS notification); set by the conversation screen */
let openConversation: string | null = null;
export const setOpenConversation = (id: string | null) => void (openConversation = id);
const dismiss = (keys: readonly string[]) =>
  void load().then((n) => n && keys.forEach((k) => void n.dismissNotificationAsync(k).catch(() => {})));
const SQL =
  "SELECT id, person_name, company, owner_user_id, handed_by_user_id, handed_by_label, handed_at, handover_note_id FROM team_conversations WHERE owner_user_id = ? AND handed_at IS NOT NULL";

function useInboxState(userId: string | null): { state: InboxState | null; raw: string | null } {
  const rows = useQuery<{ v: string | null }>("SELECT value AS v FROM local_kv WHERE id = ?", [
    userId ? stateKey(userId) : "-",
  ]);
  const raw = rows.data[0]?.v ?? null;
  // until the first read settles, no state (no baseline written from a half-loaded query)
  return { state: userId && !rows.isLoading ? parseState(raw, Date.now()) : null, raw };
}

/** Mark a hand-over as opened (the conversation screen calls this). */
export async function markHandoverOpened(db: LocalTx, userId: string | null, row: Pick<HandedRow, "id" | "handed_at">) {
  if (!userId || !row.handed_at) return;
  const cur = parseState(
    (await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = ?", [stateKey(userId)]))
      ?.value ?? null,
    Date.now(),
  );
  // opened = the notification has done its job
  if (Number.isFinite(ts(row.handed_at))) dismiss([handoverCollapseKey(row.id, ts(row.handed_at))]);
  if (cur.opened.includes(keyOf(row))) return;
  await kvSet(db, stateKey(userId), JSON.stringify(remember(cur, { opened: [keyOf(row)] }, Date.now())));
}

const MENTION_SQL =
  "SELECT id, lead_id, author_user_id, author_label, body, mentions, created_at FROM note_entries WHERE mentions LIKE ?";
const HELP_SQL =
  "SELECT * FROM help_requests WHERE julianday(expires_at) > julianday(?) OR answered_at IS NOT NULL ORDER BY created_at DESC LIMIT 50";

/** Mark a mention as opened (the conversation screen calls this for the entries of that conversation). */
export async function markMentionsOpened(
  db: LocalTx,
  userId: string | null,
  rows: readonly Pick<MentionRow, "id" | "created_at">[],
) {
  if (!userId || !rows.length) return;
  dismiss(rows.map((r) => mentionCollapseKey(r.id)));
  const cur = parseState(
    (await db.getOptional<{ value: string | null }>("SELECT value FROM local_kv WHERE id = ?", [stateKey(userId)]))
      ?.value ?? null,
    Date.now(),
  );
  const keys = rows.map(mentionKey).filter((k) => !cur.opened.includes(k));
  if (!keys.length) return;
  await kvSet(db, stateKey(userId), JSON.stringify(remember(cur, { opened: keys }, Date.now())));
}

// @relation(US-246, scope=range_start)
/** "Mentioned you": entries mentioning me, not opened yet. */
export function useMentionedMe(): MentionRow[] {
  const me = useMe();
  const rows = useQuery<MentionRow>(MENTION_SQL, [me.userId ? `%${me.userId}%` : "-"]).data;
  const { state } = useInboxState(me.userId);
  return useMemo(() => (state ? mentionInbox(rows, me, state) : []), [rows, me, state]);
}
// @relation(US-246, scope=range_end)

/** "Handed to you": hand-overs to me not opened yet, newest first. */
export function useHandedToMe(): HandedRow[] {
  const me = useMe();
  const rows = useQuery<HandedRow>(SQL, [me.userId ?? "-"]).data;
  const { state } = useInboxState(me.userId);
  return useMemo(() => (state ? inboxOf(rows, me, state) : []), [rows, me, state]);
}

export function HandoverHost() {
  usePush();
  useAccountCache();
  const s = useSession();
  const me = useMe();
  const { t: tr } = useI18n();
  const nameOf = useColleagueName();
  const rows = useQuery<HandedRow>(SQL, [me.userId ?? "-"]).data;
  const prefsRaw =
    useQuery<{ v: string | null }>("SELECT value AS v FROM local_kv WHERE id = ?", [
      me.userId ? prefsKey(me.userId) : "-",
    ]).data[0]?.v ?? null;
  const companies = useQuery<{ id: string; company: string | null }>(
    "SELECT id, company FROM leads UNION ALL SELECT id, company FROM team_conversations",
  ).data;
  const { state, raw } = useInboxState(me.userId);
  // @relation(US-246, US-247, scope=range_start)
  // mentions of me and help requests over the same live sync
  const mentions = useQuery<MentionRow>(MENTION_SQL, [me.userId ? `%${me.userId}%` : "-"]).data;
  // @relation(US-246, US-247, scope=range_end)
  const [tick, setTick] = useState(() => Math.floor(Date.now() / 30_000));
  useEffect(() => {
    const h = setInterval(() => setTick(Math.floor(Date.now() / 30_000)), 30_000);
    return () => clearInterval(h);
  }, []);
  const since = useMemo(() => new Date((tick - 2) * 30_000 - 16 * 60_000).toISOString(), [tick]);
  const help = useQuery<HelpRow>(HELP_SQL, [since]).data;
  const busy = useRef(false);

  // the first run for this login fixes the baseline (nothing older is notified: no replay on a fresh install)
  useEffect(() => {
    if (!s.local || !me.userId || !state || raw !== null) return;
    void kvSet(s.local, stateKey(me.userId), JSON.stringify(state));
  }, [s.local, me.userId, state, raw]);

  useEffect(() => {
    if (!s.local || !me.userId || !state || raw === null || busy.current) return;
    const notices = noticesOf(rows, me, state);
    const ment = mentionNotices(mentions, me, state);
    const asks = helpNotices(help, me, state, Date.now());
    const answers = answeredForMe(help, me, state);
    if (!notices.length && !ment.length && !asks.length && !answers.length) return;
    busy.current = true;
    const local = s.local;
    const userId = me.userId;
    void (async () => {
      try {
        // remembered first: a crash between here and the OS call loses one banner, never shows it twice
        await kvSet(
          local,
          stateKey(userId),
          JSON.stringify(
            remember(
              state,
              {
                notified: [
                  ...notices.flatMap((n) => n.keys),
                  ...ment.map(mentionKey),
                  ...asks.map(helpKey),
                  ...answers.map(answerKey),
                ],
              },
              Date.now(),
            ),
          ),
        );
        const n = await load();
        if (!n) return;
        const perm = await n.getPermissionsAsync().catch(() => null);
        if (!perm?.granted) return; // never asked here; the in-app entry stays
        const prefs = parsePrefs(prefsRaw);
        const companyOf = (leadId: string | null) =>
          leadId ? (companies.find((x) => x.id === leadId)?.company ?? null) : null;
        // the identifiers the OS shows right now (a push of the same item arrived while the app was in the background)
        const shown = new Set(
          ((await n.getPresentedNotificationsAsync().catch(() => [])) as { request: { identifier: string } }[]).map(
            (x) => x.request.identifier,
          ),
        );
        const skip = (key: string | undefined, leadId: string | null) =>
          (!!key && (pushSeen(key) || shown.has(key))) || (!!leadId && leadId === openConversation);
        // the colleague's cached photo as the notification picture on iOS; expo-notifications has no
        // Android large-icon field, so Android keeps the app icon until remote push (FCM `image`) lands
        const avatar = (from: MemberRef) => {
          const url = Platform.OS === "ios" ? memberPhotoFile(from) : null;
          return url ? { attachments: [{ identifier: "avatar", url, type: "public.jpeg" }] } : {};
        };
        // D36: the identifier is the server's collapse key of the same item: the OS keeps one of local and remote
        const show = (
          channel: "handover" | "mention" | "help",
          title: string,
          body: string,
          url: string,
          from: MemberRef,
          identifier?: string,
        ) =>
          n
            .scheduleNotificationAsync({
              ...(identifier ? { identifier } : {}),
              content: { title, body, data: { url, kind: "handover" }, ...avatar(from) },
              trigger: (Platform.OS === "android" ? { channelId: channel } : null) as never,
            })
            .catch(() => {});
        const textOf = (k: Parameters<typeof localText>[0], company: string | null, name: string | null) =>
          localText(k, { company, name }, (key, p) => tr(key as never, p));
        if (!isMuted(prefs, "handover"))
          for (const x of notices) {
            if (x.kind === "summary") {
              const text = noticeText(x, { note: () => null, tr: (k, p) => tr(k, p) });
              await show("handover", text.title, text.body, text.url, {
                userId: x.rows[0]?.handed_by_user_id ?? null,
                label: x.rows[0]?.handed_by_label ?? null,
              });
              continue;
            }
            const key = Number.isFinite(ts(x.row.handed_at))
              ? handoverCollapseKey(x.row.id, ts(x.row.handed_at))
              : undefined;
            if (skip(key, x.row.id)) continue;
            const text = textOf("handover", x.row.company, nameOf(x.row.handed_by_user_id, x.row.handed_by_label));
            await show(
              "handover",
              text.title,
              text.body,
              `/conversation/${x.row.id}`,
              { userId: x.row.handed_by_user_id, label: x.row.handed_by_label },
              key,
            );
          }
        if (!isMuted(prefs, "mention"))
          for (const m of ment) {
            if (skip(mentionCollapseKey(m.id), m.lead_id)) continue;
            const text = textOf("mention", companyOf(m.lead_id), nameOf(m.author_user_id, m.author_label));
            await show(
              "mention",
              text.title,
              text.body,
              `/conversation/${m.lead_id}?note=${m.id}`,
              { userId: m.author_user_id, label: m.author_label },
              mentionCollapseKey(m.id),
            );
          }
        if (!isMuted(prefs, "help"))
          for (const h of asks) {
            if (skip(helpCollapseKey(h.id), null)) continue;
            const text = textOf("help", companyOf(h.lead_id), nameOf(h.requester_user_id, h.requester_label));
            await show(
              "help",
              text.title,
              text.body,
              h.lead_id ? `/conversation/${h.lead_id}?help=${h.id}` : `/(tabs)/team?help=${h.id}`,
              { userId: h.requester_user_id, label: h.requester_label },
              helpCollapseKey(h.id),
            );
          }
        for (const h of answers)
          await show(
            "help",
            tr("help.onway", {
              name: nameOf(h.answered_by_user_id, h.answered_by_label) ?? tr("handover.notify.someone"),
            }),
            companyOf(h.lead_id) ?? "",
            h.lead_id ? `/conversation/${h.lead_id}` : "/(tabs)/team",
            { userId: h.answered_by_user_id, label: h.answered_by_label },
          );
      } finally {
        busy.current = false;
      }
    })();
  }, [s.local, me, rows, state, raw, mentions, help, tr, prefsRaw, companies, nameOf]);

  // a help request answered (by anyone) or expired takes its notification with it
  useEffect(() => {
    const now = Date.now();
    const done = help.filter((h) => h.answered_at || ts(h.expires_at) <= now).map((h) => helpCollapseKey(h.id));
    if (done.length) dismiss(done);
  }, [help, tick]);

  // a tap on a hand-over notification opens the conversation (or the list for a summary); banners while the app is open
  useEffect(() => {
    let sub: { remove(): void } | null = null;
    let live = true;
    void load().then((n) => {
      if (!n || !live) return;
      n.setNotificationHandler({
        handleNotification: async (x) => {
          // D36: remote pushes (and the harness's injected ones) follow the push rules (one notification per item)
          const remote = remotePresentation(x.request.content.data);
          if (remote) return remote;
          const mine = (x.request.content.data as { kind?: string } | null)?.kind === "handover";
          return { shouldShowBanner: mine, shouldShowList: mine, shouldPlaySound: mine, shouldSetBadge: false };
        },
      });
      sub = n.addNotificationResponseReceivedListener((r) => {
        const d = r.notification.request.content.data as { url?: string; kind?: string; signalId?: string } | null;
        if (d?.signalId) return; // a remote push: usePush routes it
        if (
          d?.kind === "handover" &&
          typeof d.url === "string" &&
          (d.url.startsWith("/conversation/") || d.url.startsWith("/(tabs)"))
        )
          router.push(d.url as never);
      });
    });
    return () => {
      live = false;
      sub?.remove();
    };
  }, []);
  return null;
}

// dev builds started for e2e device flows (EXPO_PUBLIC_E2E=1) keep the LogBox toasts out of the way of taps
if (__DEV__ && process.env.EXPO_PUBLIC_E2E === "1") LogBox.ignoreAllLogs();

// @relation(US-247, scope=range_start)
// Open requests for me ("On my way") and my answered ones ("Jonas is on the way") on every screen
setScreenOverlay(HelpBanner);
// @relation(US-247, scope=range_end)
