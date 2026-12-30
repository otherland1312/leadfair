// @relation(US-122, US-242, US-123, US-413, US-411, scope=file)
// App session provider: the encrypted local store (session/store.ts), the device context (id, HLC, clock offset),
// the lead repository, the uploader, and the sign-in state.
// Sign-in: an invite link, the event's join QR or an e-mail link opens login.tsx with a token; redeem()
// turns it into a Core session bound to this device. Every step has a deadline: sign-in completes or names a
// reason within 10 s (a sign-out never waits on a sleeping upload backoff).
// Sign-out: with unsent leads the guard asks first ("Send now" / "Sign out anyway"); "anyway" keeps
// that person's part of the queue and their session, and it uploads as theirs after the next person signs in.
// Access ending and remote wipe: the session check on connect sends what is left,
// then signs out (or empties the phone for a wipe).
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import * as SecureStore from "expo-secure-store";
import NetInfo from "@react-native-community/netinfo";
import { HttpError, Uploader, kvGet, kvSet, type Device } from "@leadfair/capture-core";
import { router as nav } from "expo-router";
import { APP_VERSION, DEFAULT_API } from "./build-env";
import { sessionApi, withDeadline, type SessionApi } from "./session/client";
import { SyncConnector } from "./session/connector";
import {
  QueueRouter,
  holdLeftovers,
  kvSegmentStore,
  maxCrudId,
  parkedCount,
  pendingLeads,
  releaseHeld,
} from "./session/queue";
import { SessionNotice, SignOutGuardSheet } from "./session/guard";
import { requestSignInLink } from "./session/link";
import { SignInError, redeemToken, signInReason, type Preview } from "./session/signin";
import {
  KEY_BASE,
  KEY_TENANT,
  KEY_TOKEN,
  openStore,
  renewDevice,
  retryParkedHere,
  storeToken,
  vault,
  type Core,
} from "./session/store";
import type { Ending, Guard, Notice, SessionState } from "./session/types";

export { reachableEndpoint } from "./session/connector";
export { SignInError, signInReason, type Preview, type SignInReason } from "./session/signin";
export type { Ending, Guard, Notice, SessionState } from "./session/types";

// @relation(US-122-AC2, scope=range_start)
/** sign-in completes or shows a reason within this time */
export const SIGN_IN_DEADLINE_MS = 10_000;
// @relation(US-122-AC2, scope=range_end)
const FIRST_SYNC_WAIT_MS = 4_000;
const CHECK_EVERY_MS = 5 * 60_000;

const Ctx = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionState["status"]>("loading");
  const [wiped, setWiped] = useState(false);
  const [apiBase, setApiBase] = useState(DEFAULT_API ?? "");
  const [label, setLabel] = useState("");
  const [eventId, setEventId] = useState<string | null>(null);
  const [uploading, setUploading] = useState<Set<string>>(new Set());
  const [lastSyncAt, setLastSyncAt] = useState<Date | null>(null);
  const [core, setCore] = useState<Core | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [tenantId, setTenantId] = useState<string | null>(null);
  const tenantRef = useRef<string | null>(null);
  tenantRef.current = tenantId;
  const [notice, setNotice] = useState<Notice | null>(null);
  const [guardState, setGuardState] = useState<{
    open: boolean;
    pending: number;
    sending: boolean;
    sent: number;
    error: "offline" | null;
  }>({ open: false, pending: 0, sending: false, sent: 0, error: null });
  const guardResolve = useRef<((signedOut: boolean) => void) | null>(null);
  const connector = useRef<SyncConnector | null>(null);
  // a 401 on the sync token, an upload or an API call of the signed-in person ends the session once
  const authLostRef = useRef<() => void>(() => {});
  const current = useRef<{ uploader: Uploader; device: Device; api: SessionApi; token: string } | null>(null);
  const lastReport = useRef(0);
  const pendingShown = useRef(false);
  const myPendingRef = useRef<() => Promise<number>>(async () => 0);
  const ending = useRef(false);
  const baseRef = useRef(apiBase);
  baseRef.current = apiBase;
  const labelRef = useRef(label);
  labelRef.current = label;

  // read the current core through a ref: a `core` dependency would give the callbacks below a new identity on
  // every core change, and the open-store effect would open a fresh database each time (the screen flickered)
  const coreRef = useRef(core);
  coreRef.current = core;

  const routerRef = useRef<QueueRouter | null>(null);
  const routerOf = useCallback((c: Core) => {
    if (!routerRef.current)
      routerRef.current = new QueueRouter({
        db: c.local,
        segments: kvSegmentStore(c.local),
        vault,
        current: () => current.current,
        baseDevice: () => coreRef.current?.device ?? null,
        // a kept session is bound to its workspace on the server; no header needed
        api: (t) => sessionApi(baseRef.current, t),
        appVersion: APP_VERSION,
        // a signed-out person's leads are all sent: their device shows 0 unsent in the console, then the kept session ends
        onSegmentDone: async (s, t) => {
          if (!t) return;
          const api = sessionApi(baseRef.current, t, { timeoutMs: 3000 });
          await api.post(`/api/devices/${s.deviceId}/status`, { pending: 0, appVersion: APP_VERSION }).catch(() => {});
          await api.post("/api/auth/sign-out", {}).catch(() => {});
        },
      });
    return routerRef.current;
  }, []);

  /** A new device identity (id + HLC) on the same local store: after a wipe or a change of login. */
  const freshDevice = useCallback(async (c: Core) => {
    const next = await renewDevice(c);
    setCore(next);
    coreRef.current = next;
    return next;
  }, []);

  const disconnect = useCallback(async (c: Core, clear = false) => {
    connector.current?.stop.abort();
    connector.current = null;
    current.current = null;
    // never let a sign-out wait on the sync client (it used to hang 45 s behind an upload backoff)
    await withDeadline(clear ? c.db.disconnectAndClear() : c.db.disconnect(), 3_000, "disconnect").catch(() => {});
  }, []);

  const wipe = useCallback(async () => {
    const c = coreRef.current;
    if (!c) return;
    const segs = await kvSegmentStore(c.local)
      .load()
      .catch(() => []);
    await disconnect(c, true);
    await SecureStore.deleteItemAsync(KEY_TOKEN);
    await SecureStore.deleteItemAsync(KEY_TENANT);
    for (const s of segs) await vault.delete(s.tokenKey).catch(() => {});
    // the wiped device id must never be reused, or the next sign-in loops on 410
    await freshDevice(c);
    setToken(null);
    setWiped(true);
    setStatus("signedOut");
    // @relation(US-411-AC2, scope=range_start)
    // Leave the camera / list at once and say why, also after a restart
    await kvSet(c.local, "wiped", "1").catch(() => {});
    // @relation(US-411-AC2, scope=range_end)
    try {
      nav.replace("/login");
    } catch {
      /* router not mounted yet: the index route redirects to /login */
    }
  }, [disconnect, freshDevice]);

  const reportStatus = useCallback(async (force = false) => {
    const cur = current.current;
    const c = coreRef.current;
    if (!cur || !c || cur.token.startsWith("lfk_")) return;
    if (!force && Date.now() - lastReport.current < 60_000) return;
    lastReport.current = Date.now();
    // only this person's unsent leads; parked (refused) leads count as not sent
    const pending =
      (await myPendingRef.current().catch(() => 0)) +
      (await parkedCount(c.local, { excludeHeld: true }).catch(() => 0));
    await cur.api.post(`/api/devices/${cur.device.id}/status`, { pending, appVersion: APP_VERSION }).catch(() => {});
  }, []);

  const connect = useCallback(
    async (c: Core, base: string, tok: string) => {
      const api = sessionApi(base, tok, { tenantId: tenantRef.current, onUnauthorized: () => authLostRef.current() });
      const uploader = new Uploader(c.device, api, { appVersion: APP_VERSION, onUploading: setUploading });
      current.current = { uploader, device: c.device, api, token: tok };
      const conn = new SyncConnector({
        api,
        device: c.device,
        router: routerOf(c),
        onWipe: () => void wipe(),
        afterUpload: () => void reportStatus(),
        onAuthLost: () => authLostRef.current(),
      });
      connector.current = conn;
      await c.db.connect(conn, { retryDelayMs: 5000 });
    },
    [wipe, routerOf, reportStatus],
  );

  // @relation(US-242, scope=range_start)
  /** Local sign-out (no guard). keep = the leads stay and upload as this person. */
  const finishSignOut = useCallback(
    async (keep: boolean, o: { held?: boolean; notice?: Notice } = {}) => {
      const c = coreRef.current;
      const cur = current.current;
      if (!c) return;
      if (cur && o.held) {
        // the session is gone; this person's queue stays theirs (held), never the next person's
        await routerOf(c).closeSegment({
          deviceId: c.device.id,
          token: null,
          label: labelRef.current,
          tokenKey: `${KEY_TOKEN}.held.${Date.now()}`,
          held: true,
        });
      } else if (cur && keep && !cur.token.startsWith("lfk_")) {
        await routerOf(c).closeSegment({
          deviceId: c.device.id,
          token: cur.token,
          label: labelRef.current,
          tokenKey: `${KEY_TOKEN}.seg.${Date.now()}`,
        });
        await withDeadline(cur.api.post("/api/auth/sign-out", { keepForUpload: true }), 3_000, "sign-out").catch(
          () => {},
        );
      } else if (cur && cur.token.startsWith("lfs_")) {
        await withDeadline(cur.api.post("/api/auth/sign-out", {}), 3_000, "sign-out").catch(() => {});
      }
      await disconnect(c);
      await SecureStore.deleteItemAsync(KEY_TOKEN);
      await SecureStore.deleteItemAsync(KEY_TENANT);
      setToken(null);
      setTenantId(null);
      setStatus("signedOut");
      if (o.notice) {
        // a forced sign-out leaves the camera at once and says why, also after a restart
        await kvSet(c.local, "notice", JSON.stringify(o.notice)).catch(() => {});
        setNotice(o.notice);
        try {
          nav.replace("/login");
        } catch {
          /* router not mounted yet: the index route redirects to /login */
        }
      }
    },
    [disconnect, routerOf],
  );
  // @relation(US-242, scope=range_end)

  // @relation(US-242, scope=range_start)
  /**
   * The server no longer knows this session (401 on the sync token, an upload or an API call). Once: the sync
   * stops, the unsent leads are held for this person (never sent as the next one) and upload as theirs
   * after they sign in again; the sign-in screen says "Signed out — sign in again" with the count, also after a restart.
   */
  const authLost = useCallback(async () => {
    const cur = current.current;
    const c = coreRef.current;
    if (!cur || !c || ending.current) return;
    ending.current = true;
    try {
      const pending = await myPendingRef.current().catch(() => 0);
      await finishSignOut(false, { held: true, notice: { kind: "sessionEnded", pending } });
    } finally {
      ending.current = false;
    }
  }, [finishSignOut]);
  // @relation(US-242, scope=range_end)
  authLostRef.current = () => void authLost();

  /** Session check (on connect and every 5 min): ending access, wipe, refresh, unsent count. */
  const checkIn = useCallback(async () => {
    const cur = current.current;
    const c = coreRef.current;
    if (!cur || !c || !cur.token.startsWith("lfs_") || ending.current) return;
    let s: { ending: Ending | "no_workspace" | "kept" | null; refreshAfter: string | null; pending?: boolean };
    try {
      s = await cur.api.get("/api/auth/session");
    } catch (e) {
      // revoked or expired elsewhere: the leads stay on the phone, held for this person
      if (e instanceof HttpError && e.status === 401) authLostRef.current();
      return;
    }
    // changes the phone parked for lack of connection go out again by themselves
    await retryParkedHere(c.repo, "network").catch(() => 0);
    if (s.ending === "wiped") return void wipe();
    if (s.ending === "no_workspace") {
      // no workspace any more: nothing to send as this person; their leads are held, not sent as someone else
      await finishSignOut(false, { held: true, notice: { kind: "accessEnded", reason: "no_workspace" } });
      return;
    }
    if (s.pending && !pendingShown.current) {
      pendingShown.current = true;
      setNotice({ kind: "pending" });
    }
    if (s.ending && s.ending !== "kept") {
      // @relation(US-123, US-413, scope=range_start)
      // Send what is left as this person, then sign out
      ending.current = true;
      // @relation(US-123, US-413, scope=range_end)
      try {
        const out = await routerOf(c).drain();
        if (out.deferred || (await myPendingRef.current()) > 0) return;
        await finishSignOut(false, { notice: { kind: "accessEnded", reason: s.ending } });
      } finally {
        ending.current = false;
      }
      return;
    }
    if (s.refreshAfter && Date.now() >= Date.parse(s.refreshAfter))
      await cur.api.post("/api/auth/session/refresh").catch(() => {});
    await reportStatus(true);
  }, [finishSignOut, wipe, routerOf, reportStatus]);

  useEffect(() => {
    if (status !== "ready") return;
    void checkIn();
    const h = setInterval(() => void checkIn(), CHECK_EVERY_MS);
    return () => clearInterval(h);
  }, [status, checkIn]);

  // the network is back: no backoff of the sync token or of an upload keeps the phone waiting
  useEffect(() => {
    let was = true;
    return NetInfo.addEventListener((n) => {
      const on = n.isConnected !== false;
      if (on && !was) connector.current?.wake();
      was = on;
    });
  }, []);

  // signed out with a kept queue: keep sending it as its owners while the app is open
  useEffect(() => {
    if (status !== "signedOut" || !core) return;
    let stop = false;
    const tick = async () => {
      if (stop) return;
      const segs = await kvSegmentStore(core.local)
        .load()
        .catch(() => []);
      if (segs.length)
        await routerOf(core)
          .drain()
          .catch(() => {});
    };
    void tick();
    const h = setInterval(() => void tick(), 30_000);
    return () => {
      stop = true;
      clearInterval(h);
    };
  }, [status, core, routerOf]);

  // open the local store once
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const c = await openStore();
      const { db, local } = c;
      if (cancelled) {
        await db.close();
        return;
      }
      setCore(c);
      coreRef.current = c;
      setEventId(await kvGet(local, "event_id"));
      setLabel((await kvGet(local, "label")) ?? "");
      const base = (await SecureStore.getItemAsync(KEY_BASE)) ?? DEFAULT_API ?? "";
      const tok = await SecureStore.getItemAsync(KEY_TOKEN);
      const ten = await SecureStore.getItemAsync(KEY_TENANT);
      setTenantId(ten);
      tenantRef.current = ten;
      const kept = await kvGet(local, "notice");
      if (!tok && (await kvGet(local, "wiped")) === "1") setWiped(true);
      if (kept && !tok) {
        try {
          setNotice(JSON.parse(kept) as Notice);
        } catch {
          /* ignore */
        }
      }
      setApiBase(base);
      baseRef.current = base;
      if (tok) {
        setToken(tok);
        setStatus("ready");
        // offline start is fine: PowerSync keeps retrying in the background
        connect(c, base, tok).catch(() => {});
      } else setStatus("signedOut");
      // a new Date per status event would re-render every session consumer even when nothing changed
      db.registerListener({
        statusChanged: (s) => {
          const at = s.lastSyncedAt;
          if (at) setLastSyncAt((prev) => (prev?.getTime() === at.getTime() ? prev : at));
        },
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [connect]);

  /** store the session, connect, wait briefly for the first sync (never longer than the deadline allows) */
  const establish = useCallback(
    async (c: Core, base: string, tok: string, who: string, tenant: string | null = null) => {
      await storeToken(tok);
      await SecureStore.setItemAsync(KEY_BASE, base);
      if (tenant) await SecureStore.setItemAsync(KEY_TENANT, tenant);
      else await SecureStore.deleteItemAsync(KEY_TENANT);
      setTenantId(tenant);
      tenantRef.current = tenant;
      await kvSet(c.local, "notice", null).catch(() => {});
      await kvSet(c.local, "wiped", null).catch(() => {});
      setNotice(null);
      pendingShown.current = false;
      await kvSet(c.local, "label", who);
      setLabel(who);
      setApiBase(base);
      setWiped(false);
      setToken(tok);
      await connect(c, base, tok);
      // this person's held leads (their session had ended) go back into the queue, as theirs
      await releaseHeld(c.repo, who).catch(() => 0);
      await retryParkedHere(c.repo, "network").catch(() => 0);
      await withDeadline(c.db.waitForFirstSync(), FIRST_SYNC_WAIT_MS, "first sync").catch(() => {});
      setStatus("ready");
    },
    [connect],
  );

  const signIn = useCallback<SessionState["signIn"]>(
    async ({ base, email, deviceKey }) => {
      const c0 = coreRef.current;
      if (!c0) throw new Error("not ready");
      const run = async () => {
        let tok = deviceKey?.trim() ?? "";
        if (!tok)
          tok = (await sessionApi(base, null).post<{ token: string }>("/api/dev/login", { email, mfa: false })).token;
        const cfg = await sessionApi(base, tok).get<{ capturedBy: string }>("/api/config");
        // a device id belongs to one login on the server: another login gets a new identity
        const prev = await kvGet(c0.local, "label");
        if (prev && prev !== cfg.capturedBy)
          await holdLeftovers(routerOf(c0), { deviceId: c0.device.id, label: prev }).catch(() => null);
        const c = prev && prev !== cfg.capturedBy ? await freshDevice(c0) : c0;
        await establish(c, base, tok, cfg.capturedBy);
      };
      await withDeadline(run(), SIGN_IN_DEADLINE_MS, "sign-in").catch((e) => Promise.reject(signInReason(e)));
    },
    [freshDevice, establish, routerOf],
  );

  const redeem = useCallback<SessionState["redeem"]>(
    async (o) => {
      const c0 = coreRef.current;
      if (!c0) throw new SignInError("failed", "not ready");
      const base = baseRef.current;
      const run = async () => {
        // the session is bound to this device id: a store someone used before gets a new identity first; what the old
        // identity left in the queue is held for its person first
        const prevLabel = await kvGet(c0.local, "label");
        if (prevLabel)
          await holdLeftovers(routerOf(c0), { deviceId: c0.device.id, label: prevLabel }).catch(() => null);
        const c = prevLabel ? await freshDevice(c0) : c0;
        const r = await redeemToken(sessionApi(base, null), o, c.device.id);
        if (r.event) {
          await kvSet(c.local, "event_id", r.event.id);
          setEventId(r.event.id);
        }
        await establish(c, base, r.token, r.label, r.tenantId ?? null);
        if (r.previous && r.previous.pending > 0) setNotice({ kind: "lostPhone", pending: r.previous.pending });
        else if (r.pending) {
          pendingShown.current = true;
          setNotice({ kind: "pending" });
        }
        return { eventId: r.event?.id ?? null, eventName: r.event?.name ?? null };
      };
      return withDeadline(run(), SIGN_IN_DEADLINE_MS, "sign-in").catch((e) => Promise.reject(signInReason(e)));
    },
    [freshDevice, establish, routerOf],
  );

  const preview = useCallback<SessionState["preview"]>(async (t) => {
    return withDeadline(
      sessionApi(baseRef.current, null).post<Preview>("/api/auth/preview", { token: t }),
      SIGN_IN_DEADLINE_MS,
      "preview",
    ).catch((e) => Promise.reject(signInReason(e)));
  }, []);

  // "sent" only when the API's answer arrived; unreachable = "No connection to the server — try again"
  const requestLink = useCallback<SessionState["requestLink"]>(
    (email, language) => requestSignInLink(sessionApi(baseRef.current, null), email, language, SIGN_IN_DEADLINE_MS),
    [],
  );

  /** unsent leads of the signed-in person (the part of the queue after every kept segment) */
  const myPending = useCallback(async () => {
    const c = coreRef.current;
    if (!c) return 0;
    const segs = await kvSegmentStore(c.local).load();
    const from = segs.length ? Math.max(...segs.map((s) => s.upTo)) : 0;
    // plus this person's held leads (they are on this phone and not sent)
    return (
      (await pendingLeads(c.local, { from, to: Math.max(from, await maxCrudId(c.local)) })) +
      (await parkedCount(c.local, { heldFor: labelRef.current }))
    );
  }, []);
  myPendingRef.current = myPending;

  const signOut = useCallback<SessionState["signOut"]>(
    async (o = {}) => {
      const mode = o.mode ?? "ask";
      if (mode === "force") return finishSignOut(false).then(() => true);
      if (mode === "keep") return finishSignOut(true).then(() => true);
      const pending = await myPending().catch(() => 0);
      if (pending === 0) return finishSignOut(false).then(() => true);
      // @relation(US-242-AC1, scope=range_start)
      // Say it once, plainly, before anything happens
      guardResolve.current?.(false);
      // @relation(US-242-AC1, scope=range_end)
      setGuardState({ open: true, pending, sending: false, sent: 0, error: null });
      return new Promise<boolean>((resolve) => {
        guardResolve.current = resolve;
      });
    },
    [finishSignOut, myPending],
  );

  const guard = useMemo<Guard>(() => {
    const close = (signedOut: boolean) => {
      setGuardState((g) => ({ ...g, open: false, sending: false }));
      guardResolve.current?.(signedOut);
      guardResolve.current = null;
    };
    return {
      ...guardState,
      async sendNow() {
        const c = coreRef.current;
        if (!c) return;
        setGuardState((g) => ({ ...g, sending: true, error: null }));
        try {
          const out = await routerOf(c).drain();
          const left = await myPending();
          if (out.deferred || left > 0) {
            setGuardState((g) => ({ ...g, sending: false, sent: g.sent + out.sent, pending: left, error: "offline" }));
            return;
          }
        } catch {
          setGuardState((g) => ({ ...g, sending: false, error: "offline" }));
          return;
        }
        await finishSignOut(false);
        close(true);
      },
      async signOutAnyway() {
        await finishSignOut(true);
        close(true);
      },
      cancel() {
        close(false);
      },
    };
  }, [guardState, routerOf, myPending, finishSignOut]);

  const selectEvent = useCallback(async (id: string | null) => {
    const c = coreRef.current;
    if (!c) return;
    await kvSet(c.local, "event_id", id);
    setEventId(id);
  }, []);

  const api = useMemo(
    () =>
      token && status === "ready"
        ? sessionApi(apiBase, token, { tenantId, onUnauthorized: () => authLostRef.current() })
        : null,
    [token, status, apiBase, tenantId],
  );
  const dismissNotice = useCallback(() => {
    setNotice(null);
    const c = coreRef.current;
    if (c) void kvSet(c.local, "notice", null).catch(() => {});
  }, []);

  const value = useMemo<SessionState>(
    () => ({
      status,
      wiped,
      apiBase,
      label,
      eventId,
      db: core?.db ?? null,
      local: core?.local ?? null,
      device: core?.device ?? null,
      repo: core?.repo ?? null,
      uploading,
      lastSyncAt,
      api,
      notice,
      dismissNotice,
      signIn,
      redeem,
      preview,
      requestLink,
      signOut,
      guard,
      selectEvent,
    }),
    [
      status,
      wiped,
      apiBase,
      label,
      eventId,
      core,
      uploading,
      lastSyncAt,
      api,
      notice,
      dismissNotice,
      signIn,
      redeem,
      preview,
      requestLink,
      signOut,
      guard,
      selectEvent,
    ],
  );
  return (
    <Ctx.Provider value={value}>
      {children}
      <SignOutGuardSheet />
      <SessionNotice />
    </Ctx.Provider>
  );
}

export function useSession(): SessionState {
  const v = useContext(Ctx);
  if (!v) throw new Error("SessionProvider missing");
  return v;
}

/** Repository + device for screens that only render when signed in. */
export function useCore() {
  const s = useSession();
  if (!s.repo || !s.device || !s.local || !s.db) throw new Error("session not ready");
  return { repo: s.repo, device: s.device, local: s.local, db: s.db, eventId: s.eventId, label: s.label };
}

export { SignedInAs, useSignOutGuard } from "./session/guard";
