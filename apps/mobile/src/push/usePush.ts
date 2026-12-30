// @relation(US-249, US-249-AC1, US-249-AC6, US-229-AC6, scope=file)
// The phone side of remote push (D36), mounted once through HandoverHost:
//   - registers the FCM / APNs token for this device session when signed in with the OS permission,
//     again after the language or the permission changed, when the native token changes, and at most once a
//     day when the app comes to the foreground, so a token the server dropped heals by itself;
//   - creates one Android channel per kind and the action categories (help: On my way; key account:
//     Call, I'm coming);
//   - a tap on a push (or one injected by the test harness) opens the conversation at the right place:
//     the hand-over entry, the mentioned note, the help request with "On my way", the key-account owner card; it
//     counts the open once per signal (team level only); "On my way" answers the request, "I'm coming"
//     tells the capturer;
//   - the tap that started the app is routed once per process and never after another person signed in;
//   - every push this phone showed or opened is remembered by its collapse key, so the live sync does not post
//     the same item again (HandoverHost reads pushSeen());
//   - the switches are cached on the phone (local_kv push.prefs:<user>) for the live-sync notifications;
//   - sign-out clears the previous person's notifications from the shade.
import { useEffect, useRef } from "react";
import { AppState, Linking } from "react-native";
import { router } from "expo-router";
import * as SecureStore from "expo-secure-store";
import { answerHelp, kvSet } from "@leadfair/capture-core";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { useMe } from "../conversation/hooks";
import {
  ACTION_COMING,
  ACTION_ON_MY_WAY,
  actionUrl,
  launchDecision,
  needsReRegister,
  parsePushData,
  prefsKey,
  presentInForeground,
  type PushData,
  type PushPrefs,
} from "./model";
import { loadNotifications, registerPushToken, setPushCategories, setPushChannels } from "./native";
import { useColleagueName } from "./names";

let registeredFor: string | null = null;
let registeredAt: number | null = null;
/** responses already routed in this process; the instant the current person's session began here */
const handled = new Set<string>();
let sessionSince = 0;
/**
 * when the person on this phone changed, kept across app restarts (the OS hands the last tap to a new process
 * again). Taps are routed only after the signed-in person is known (whoKnown) and only if they happened after that
 * person's session began here.
 */
const SINCE_KEY = "lc.push.since";
const WHO_KEY = "lc.push.who";
let whoResolve: () => void = () => {};
const whoKnown = new Promise<void>((r) => (whoResolve = r));
async function checkWho(label: string) {
  const [who, since] = await Promise.all([
    SecureStore.getItemAsync(WHO_KEY).catch(() => null),
    SecureStore.getItemAsync(SINCE_KEY).catch(() => null),
  ]);
  sessionSince = Math.max(sessionSince, Number(since) || 0);
  if (who !== null && who !== label) {
    sessionSince = Date.now();
    await SecureStore.setItemAsync(SINCE_KEY, String(sessionSince)).catch(() => {});
    // a shared booth phone: the previous person's screens (a conversation opened from their push) are not the next
    // person's start (the stacked screens are dismissed)
    try {
      if (router.canDismiss?.()) router.dismissAll();
    } catch {
      // the navigator is not mounted yet: it starts on its tabs anyway
    }
  }
  if (who !== label) await SecureStore.setItemAsync(WHO_KEY, label).catch(() => {});
  whoResolve();
}
let lastLabel: string | null = null;
/** collapse keys of pushes shown or opened on this phone (this process) */
const seen = new Set<string>();
const opened = new Set<string>();
export const pushSeen = (collapseKey: string) => seen.has(collapseKey);
export const rememberPush = (collapseKey: string) => void seen.add(collapseKey);

// @relation(US-249-AC6, scope=range_start)
/**
 * The test harness's injected push (dev builds only): a local notification carrying a remote push's
 * data, shown after `delayS` seconds (so a flow can send the app to the background first). Opened by the link
 * `leadfair:///settings?pi=<encodeURIComponent(JSON {title, body, data, category?, delayS?})>`.
 */
export async function injectPush(title: string, body: string, data: PushData, category?: string, delayS = 0) {
  const n = await loadNotifications();
  if (!n) return;
  const trigger =
    delayS > 0
      ? ({ type: "timeInterval", seconds: delayS, repeats: false, channelId: data.kind } as never)
      : ({ channelId: data.kind } as never);
  await n
    .scheduleNotificationAsync({
      identifier: data.collapseKey,
      content: { title, body, data: { ...data, injected: "1" }, ...(category ? { categoryIdentifier: category } : {}) },
      trigger,
    })
    .catch(() => {});
}
// @relation(US-249-AC6, scope=range_end)

function injectFromLink(url: string | null | undefined) {
  const m = url ? /[?&]pi=([^&#]+)/.exec(url) : null;
  if (!m) return;
  try {
    const v = JSON.parse(decodeURIComponent(m[1]!)) as {
      title: string;
      body: string;
      data: unknown;
      category?: string;
      delayS?: number;
    };
    const d = parsePushData(v.data);
    if (d)
      void injectPush(
        String(v.title).slice(0, 120),
        String(v.body).slice(0, 200),
        d,
        v.category,
        Math.min(Math.max(Number(v.delayS) || 0, 0), 60),
      );
  } catch {
    // not an injection link
  }
}

/** The notification handler's decision for our remote pushes (null = not a remote push of ours). */
export function remotePresentation(
  data: unknown,
): { shouldShowBanner: boolean; shouldShowList: boolean; shouldPlaySound: boolean; shouldSetBadge: boolean } | null {
  const d = parsePushData(data);
  if (!d) return null;
  const show = presentInForeground(d);
  if (show) seen.add(d.collapseKey);
  return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
}

export function usePush() {
  const s = useSession();
  const me = useMe();
  const nameOf = useColleagueName();
  const { t: tr, lang } = useI18n();
  const meRef = useRef(me);
  meRef.current = me;
  const nameRef = useRef(nameOf);
  nameRef.current = nameOf;
  const sRef = useRef(s);
  sRef.current = s;

  // a different person signing in on this phone starts a new session window (also across app restarts)
  useEffect(() => {
    if (s.status !== "ready" || !s.label) return;
    if (lastLabel !== null && lastLabel !== s.label) sessionSince = Date.now();
    lastLabel = s.label;
    void checkWho(s.label);
  }, [s.status, s.label]);

  // registration: once per (device, login, language), when the token changes, and once a day on foreground
  useEffect(() => {
    if (s.status !== "ready" || !s.api || !s.device) return;
    const api = s.api;
    const deviceId = s.device.id;
    const key = `${deviceId}|${s.label}|${lang}`;
    const run = (force = false) => {
      if (!force && registeredFor === key && !needsReRegister(registeredAt, Date.now())) return;
      void registerPushToken(api, deviceId, lang === "en" ? "en" : "de").then((o) => {
        if (o === "registered") {
          registeredFor = key;
          registeredAt = Date.now();
        }
      });
    };
    run();
    const sub = AppState.addEventListener("change", (st) => st === "active" && run());
    let tok: { remove(): void } | null = null;
    let live = true;
    void loadNotifications().then((n) => {
      if (n && live) tok = n.addPushTokenListener(() => run(true));
    });
    return () => {
      live = false;
      sub.remove();
      tok?.remove();
    };
  }, [s.status, s.api, s.device, s.label, lang]);

  // sign-out (or wipe) leaves nothing of the previous person in the shade
  useEffect(() => {
    if (s.status === "ready") return;
    registeredFor = null;
    registeredAt = null;
    if (s.status === "signedOut") {
      seen.clear();
      void loadNotifications().then((n) => n?.dismissAllNotificationsAsync().catch(() => {}));
    }
  }, [s.status]);

  // the switches, cached for the live-sync notifications of HandoverHost
  useEffect(() => {
    if (s.status !== "ready" || !s.api || !s.local || !me.userId) return;
    const local = s.local;
    const userId = me.userId;
    void s.api.get<PushPrefs>("/api/push/prefs").then(
      (p) => kvSet(local, prefsKey(userId), JSON.stringify(p)),
      () => {},
    );
  }, [s.status, s.api, s.local, me.userId]);

  useEffect(() => {
    void setPushCategories((k) => tr(k));
    void setPushChannels((k) => tr(k));
  }, [tr]);

  // dev builds: the e2e harness injects pushes through a link (never in a production build)
  useEffect(() => {
    if (!__DEV__) return;
    void Linking.getInitialURL().then(injectFromLink, () => {});
    const sub = Linking.addEventListener("url", (e) => injectFromLink(e.url));
    return () => sub.remove();
  }, []);

  // taps (and notification actions) on remote / injected pushes
  useEffect(() => {
    let subs: { remove(): void }[] = [];
    let live = true;
    const handle = async (data: unknown, action: string) => {
      const d = parsePushData(data);
      if (!d) return;
      seen.add(d.collapseKey);
      const cur = sRef.current;
      void loadNotifications().then((n) => n?.dismissNotificationAsync(d.collapseKey).catch(() => {}));
      if (!opened.has(d.signalId)) {
        opened.add(d.signalId);
        void cur.api?.post(`/api/signals/${d.signalId}/opened`, {}).catch(() => {});
      }
      if (d.kind === "help" && action === ACTION_ON_MY_WAY && cur.device) {
        const m = meRef.current;
        await answerHelp(cur.device, d.sourceId, {
          userId: m.userId,
          label: nameRef.current(m.userId, m.label) ?? m.label,
        }).catch(() => {});
      }
      if (d.kind === "key_account" && action === ACTION_COMING)
        void cur.api?.post(`/api/signals/${d.signalId}/coming`, {}).catch(() => {});
      router.push(actionUrl(d, action) as never);
    };
    const ms = (d: number) => (d > 1e12 ? d : d * 1000);
    // the person on the phone is known before a tap is routed (bounded: a slow secure store never blocks a tap)
    const known = () => Promise.race([whoKnown, new Promise<void>((r) => setTimeout(r, 3_000))]);
    void loadNotifications().then((n) => {
      if (!n || !live) return;
      const registeredAt = Date.now();
      subs.push(
        n.addNotificationResponseReceivedListener(async (r) => {
          const id = `${r.notification.request.identifier}:${r.actionIdentifier}:${r.notification.date}`;
          const at = ms(r.notification.date);
          // a live tap (posted while this listener runs) routes at once; an older response handed to a fresh listener
          // (a remount or restart after sign-in) follows the launch rule
          if (at < registeredAt) {
            await known();
            if (!launchDecision({ id, at }, { handled, sessionSince })) return;
          } else if (handled.has(id)) return;
          handled.add(id);
          // the OS keeps the last response across an app restart: clear it once routed
          void n.clearLastNotificationResponseAsync?.().catch(() => {});
          void handle(r.notification.request.content.data, r.actionIdentifier);
        }),
      );
      // a push that arrived while the app is in front (shown or not): the live sync must not repeat it
      subs.push(
        n.addNotificationReceivedListener((x) => {
          const d = parsePushData(x.request.content.data);
          if (d) seen.add(d.collapseKey);
        }),
      );
      // a tap that started the app (killed before): once per process, never for a later session
      void n.getLastNotificationResponseAsync?.().then(async (r) => {
        if (!r || !live) return;
        await known();
        const id = `${r.notification.request.identifier}:${r.actionIdentifier}:${r.notification.date}`;
        if (!launchDecision({ id, at: ms(r.notification.date) }, { handled, sessionSince })) return;
        handled.add(id);
        void n.clearLastNotificationResponseAsync?.().catch(() => {});
        void handle(r.notification.request.content.data, r.actionIdentifier);
      });
    });
    return () => {
      live = false;
      subs.forEach((x) => x.remove());
      subs = [];
    };
  }, []);
}
