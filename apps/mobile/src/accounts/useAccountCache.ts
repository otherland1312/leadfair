// @relation(US-210-AC2, scope=file)
// The offline top-account cache (D36, AC6), kept by the root host (HandoverHost): downloaded over REST
// (GET /api/accounts/top?event=) when there is none for the event or it is older than 12 h (so the phone holds a
// fresh copy the evening before each event day), and on demand from Settings; deleted when the event has ended
// (validUntil), at sign-out and after a remote wipe (the session leaves "ready"). Stored in local_kv, never synced.
import { useEffect } from "react";
import { AppState } from "react-native";
import { kvGet, kvSet, type LocalTx } from "@leadfair/capture-core";
import { useSession } from "../session";
import { cacheKey, cacheValid, parseCache, searchCache, shouldRefresh, type AccountCache, type Label } from "./model";

const listeners = new Set<() => void>();
export const onCacheChange = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));

export async function readCache(local: LocalTx, eventId: string): Promise<AccountCache | null> {
  const c = parseCache(await kvGet(local, cacheKey(eventId)).catch(() => null));
  if (c && !cacheValid(c, eventId, Date.now())) {
    await kvSet(local, cacheKey(eventId), null).catch(() => {});
    return null;
  }
  return c;
}

/** Download now (Settings "Update customer list" and the host). "off" = recognition off (no CRM / scope / outage). */
export async function refreshCache(
  api: { get<T>(path: string): Promise<T> },
  local: LocalTx,
  eventId: string,
): Promise<"ok" | "off" | "failed"> {
  try {
    const r = await api.get<AccountCache & { status: "ok" | "off" }>(
      `/api/accounts/top?event=${encodeURIComponent(eventId)}`,
    );
    if (r.status !== "ok") {
      await kvSet(local, cacheKey(eventId), null);
      listeners.forEach((f) => f());
      return "off";
    }
    const c: AccountCache = {
      eventId,
      fetchedAt: r.fetchedAt,
      validUntil: r.validUntil,
      accounts: r.accounts.map((a) => ({ name: a.name, domain: a.domain, ownerName: a.ownerName })),
    };
    await kvSet(local, cacheKey(eventId), JSON.stringify(c));
    listeners.forEach((f) => f());
    return "ok";
  } catch {
    return "failed";
  }
}

/** Delete every cached account list on this phone (sign-out, wipe). */
export async function clearCaches(local: LocalTx) {
  await local.execute("DELETE FROM local_kv WHERE id LIKE 'accounts.top:%'").catch(() => {});
  listeners.forEach((f) => f());
}

export function useAccountCache() {
  const s = useSession();
  useEffect(() => {
    if (!s.local) return;
    if (s.status === "signedOut") void clearCaches(s.local);
  }, [s.status, s.local]);
  useEffect(() => {
    if (s.status !== "ready" || !s.api || !s.local || !s.eventId) return;
    const api = s.api;
    const local = s.local;
    const eventId = s.eventId;
    const tick = async () => {
      const c = await readCache(local, eventId);
      if (shouldRefresh(c, eventId, Date.now())) await refreshCache(api, local, eventId);
    };
    void tick();
    const h = setInterval(() => void tick(), 30 * 60_000);
    const sub = AppState.addEventListener("change", (st) => st === "active" && void tick());
    return () => {
      clearInterval(h);
      sub.remove();
    };
  }, [s.status, s.api, s.local, s.eventId]);
}

/**
 * the customer recognition for a capture's toast (the colleague-label slot): the offline cache at once, the
 * server within the budget when online. Never awaited by the capture path (XG-SP-2).
 */
export async function recogniseCapture(
  o: { api: { get<T>(path: string): Promise<T> } | null; local: LocalTx; eventId: string; online: boolean },
  k: { company?: string | null; email?: string | null; website?: string | null },
): Promise<Label | null> {
  const cached = searchCache(await readCache(o.local, o.eventId), k);
  if (!o.api || !o.online || (!k.company && !k.email && !k.website)) return cached;
  const q = new URLSearchParams({
    event: o.eventId,
    ...(k.company ? { company: k.company } : {}),
    ...(k.email ? { email: k.email } : {}),
    ...(k.website ? { website: k.website } : {}),
  });
  const v = await Promise.race([
    o.api
      .get<{ status: string; accountName: string | null; ownerName: string | null }>(`/api/accounts/match?${q}`)
      .catch(() => null),
    new Promise<null>((r) => setTimeout(() => r(null), 2_500)),
  ]);
  if (!v) return cached;
  if ((v.status === "matched" || v.status === "possible") && v.accountName)
    return { accountName: v.accountName, ownerName: v.ownerName, from: "server", possible: v.status === "possible" };
  return v.status === "none" ? null : cached;
}

/** "Yes, customer" from the toast, kept until the conversation synced (AccountLine sends it). */
export const rememberConfirm = (local: LocalTx, leadId: string) => kvSet(local, `accounts.confirm:${leadId}`, "1");
