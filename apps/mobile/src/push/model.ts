// @relation(US-249, scope=file)
// Remote push on the phone (D36), pure rules (unit-tested in model.test.ts):
//   - a push's data (kind, signalId, leadId, sourceId, collapseKey, url) is checked before anything routes on it;
//   - with the app running, the live-sync notification of the same item shows and the remote push is suppressed
//     (one notification per item): hand-over, mention and help pushes are not presented in the foreground; a
//     key-account push has no live-sync twin and is presented;
//   - the local notification of a live-sync item uses the server's collapse key as its identifier, so the OS
//     replaces one by the other instead of showing both (Android tag / iOS identifier).

export const PUSH_KINDS = ["handover", "mention", "help", "key_account"] as const;
export type PushKind = (typeof PUSH_KINDS)[number];

export interface PushData {
  kind: PushKind;
  signalId: string;
  leadId: string;
  sourceId: string;
  collapseKey: string;
  url: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF = /^[A-Za-z0-9._:@-]{1,200}$/;

/** The data of a remote (or harness-injected) push, or null when it is not one of ours / malformed. */
export function parsePushData(d: unknown): PushData | null {
  if (!d || typeof d !== "object") return null;
  const x = d as Record<string, unknown>;
  if (!PUSH_KINDS.includes(x.kind as PushKind)) return null;
  if (typeof x.signalId !== "string" || !UUID.test(x.signalId)) return null;
  if (typeof x.leadId !== "string" || (x.leadId !== "" && !UUID.test(x.leadId))) return null;
  if (typeof x.sourceId !== "string" || !REF.test(x.sourceId)) return null;
  if (typeof x.collapseKey !== "string" || !REF.test(x.collapseKey)) return null;
  if (typeof x.url !== "string" || !safeUrl(x.url)) return null;
  return {
    kind: x.kind as PushKind,
    signalId: x.signalId,
    leadId: x.leadId,
    sourceId: x.sourceId,
    collapseKey: x.collapseKey,
    url: x.url,
  };
}

/** Only in-app routes: a conversation (with its entry / note / help anchor) or a tab. */
export function safeUrl(u: string): boolean {
  return (
    /^\/conversation\/[0-9a-f-]{36}(\?(entry=handover|entry=account(&act=(call|coming))?|note=[A-Za-z0-9._:@-]{1,200}|help=[A-Za-z0-9._:@-]{1,200}))?$/i.test(
      u,
    ) || /^\/\(tabs\)(\/team)?(\?help=[A-Za-z0-9._:@-]{1,200})?$/.test(u)
  );
}

/** Foreground: present the remote push? (the live-sync notification covers hand-overs, mentions and help) */
export function presentInForeground(d: PushData): boolean {
  return d.kind === "key_account";
}

/** Collapse keys of the live-sync local notifications, equal to the server's (signals: `<kind>:<sourceId>`). */
export const handoverCollapseKey = (leadId: string, handedAtMs: number) => `handover:${leadId}.${handedAtMs}`;
export const mentionCollapseKey = (noteId: string) => `mention:${noteId}`;
export const helpCollapseKey = (helpId: string) => `help:${helpId}`;

/** Notification action ids (the categories "help" and "key_account", iOS and Android). */
export const ACTION_ON_MY_WAY = "onmyway";
export const ACTION_COMING = "coming";
export const ACTION_CALL = "call";

/** where a key-account action opens: the conversation's owner card, which calls / answers from there. */
export function actionUrl(d: PushData, action: string): string {
  if (
    d.kind === "key_account" &&
    (action === ACTION_CALL || action === ACTION_COMING) &&
    d.url.endsWith("?entry=account")
  )
    return `${d.url}&act=${action}`;
  return d.url;
}

/**
 * the tap that started the app is routed once per process (a remount after sign-in never replays it) and only
 * if it happened after the current session began (a shared booth phone: never the previous person's push).
 */
export function launchDecision(
  r: { id: string; at: number } | null,
  o: { handled: ReadonlySet<string>; sessionSince: number },
): boolean {
  return !!r && !o.handled.has(r.id) && r.at >= o.sessionSince;
}

/** re-register the token when the app comes to the foreground, at most once a day (a deleted token heals). */
export const REREGISTER_MS = 24 * 3_600_000;
export const needsReRegister = (lastAt: number | null, now: number) => lastAt === null || now - lastAt >= REREGISTER_MS;

/** one Android channel per kind (the user can set sound / lock screen per kind); help is loudest. */
export const PUSH_CHANNELS: readonly { id: PushKind; importance: number }[] = [
  { id: "help", importance: 5 },
  { id: "key_account", importance: 4 },
  { id: "handover", importance: 4 },
  { id: "mention", importance: 3 },
];

type Tr = (k: string, p?: Record<string, string | number>) => string;
/** the live-sync notification says what the remote push says: company first, the colleague's first name. */
export function localText(
  kind: "handover" | "mention" | "help",
  v: { company: string | null; name: string | null },
  tr: Tr,
): { title: string; body: string } {
  const name = v.name ?? tr("push.local.someone");
  return { title: v.company ?? tr(`push.local.${kind}.title`), body: tr(`push.local.${kind}`, { name }) };
}

export interface PushPrefs {
  handover: boolean;
  mention: boolean;
  help: boolean;
  key_account: boolean;
}
export const ALL_ON: PushPrefs = { handover: true, mention: true, help: true, key_account: true };
export const prefsKey = (userId: string) => `push.prefs:${userId}`;
export function parsePrefs(raw: string | null | undefined): PushPrefs {
  try {
    const v = JSON.parse(raw ?? "null") as Partial<PushPrefs> | null;
    return v && typeof v === "object"
      ? { ...ALL_ON, ...Object.fromEntries(PUSH_KINDS.filter((k) => typeof v[k] === "boolean").map((k) => [k, v[k]])) }
      : ALL_ON;
  } catch {
    return ALL_ON;
  }
}
/** switched off in Settings = no OS notification from the live sync either (the in-app entry stays) */
export const isMuted = (p: PushPrefs, kind: PushKind) => p[kind] === false;

/** What the phone registers: the native token's platform; tokens of other kinds (Expo) are not ours. */
export function tokenBody(
  t: { type: string; data: unknown },
  o: { deviceId: string; appVersion?: string; language: "de" | "en" },
) {
  if (
    (t.type !== "android" && t.type !== "ios") ||
    typeof t.data !== "string" ||
    !/^[A-Za-z0-9_:.-]{16,4096}$/.test(t.data)
  )
    return null;
  return {
    deviceId: o.deviceId,
    platform: t.type,
    token: t.data,
    ...(o.appVersion ? { appVersion: o.appVersion } : {}),
    language: o.language,
  };
}
