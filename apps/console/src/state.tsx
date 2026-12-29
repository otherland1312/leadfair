// Session state: who is signed in (GET /api/me), the workspace, its events, the selected event, and
// the permission check mirrored from @leadfair/policy (the API enforces it again on every call).
import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { can as policyCan, type Action, type Role } from "@leadfair/policy";
import { api, getSession, onSession, setTenant } from "./api.ts";
import type { WorkspaceBrand } from "./ui/customer-logo.tsx";
import type { Edition } from "./routes.ts";

export interface Me {
  identity: { email?: string; subject: string; mfa: boolean } | null;
  /** brand: workspace logo + accent (null: the leadfair logo) */
  memberships: {
    tenantId: string;
    tenantName: string | null;
    role: Role;
    eventScopes: string[] | null;
    brand?: WorkspaceBrand | null;
  }[];
  principal: {
    kind: "user" | "apikey";
    tenantId: string;
    role: Role;
    eventScopes: string[] | null;
    mfa: boolean;
  } | null;
}
export interface EventSummary {
  id: string;
  slug: string;
  name: string;
  startsOn: string | null;
  endsOn: string | null;
}

interface AppState {
  token: string | null;
  me: Me | null;
  events: EventSummary[];
  eventId: string | null;
  setEventId: (id: string | null) => void;
  refresh: () => Promise<void>;
  refreshEvents: () => Promise<EventSummary[]>;
  can: (a: Action, eventId?: string) => boolean;
  /** the server's edition (GET /api/auth/config): billing exists only when hosted */
  edition: Edition;
  ready: boolean;
}

const Ctx = createContext<AppState | null>(null);
const EV = "lc.console.event";

export function AppProvider({ children }: { children: ReactNode }) {
  const [token, setTok] = useState(getSession().token);
  const [me, setMe] = useState<Me | null>(null);
  const [events, setEvents] = useState<EventSummary[]>([]);
  const [eventId, setEv] = useState<string | null>(() => {
    try {
      return localStorage.getItem(EV);
    } catch {
      return null;
    }
  });
  const [ready, setReady] = useState(false);
  const [edition, setEdition] = useState<Edition | null>(null);
  const editionRef = useRef<Edition | null>(null);

  const setEventId = (id: string | null) => {
    setEv(id);
    try {
      if (id) localStorage.setItem(EV, id);
      else localStorage.removeItem(EV);
    } catch {
      /* ignore */
    }
  };

  const refreshEvents = useCallback(async () => {
    const evs = await api<EventSummary[]>("GET", "/api/events");
    setEvents(evs);
    setEv((cur) => (cur && evs.some((e) => e.id === cur) ? cur : (evs[0]?.id ?? null)));
    return evs;
  }, []);

  const refresh = useCallback(async () => {
    // public and fixed for the server's lifetime: read once; unknown counts as self-hosted (no billing)
    if (!editionRef.current) {
      const cfg = await api<{ edition?: Edition }>("GET", "/api/auth/config").catch(() => null);
      editionRef.current = cfg?.edition === "hosted" ? "hosted" : "selfhosted";
      setEdition(editionRef.current);
    }
    if (!getSession().token) {
      setMe(null);
      setReady(true);
      return;
    }
    try {
      let m = await api<Me>("GET", "/api/me");
      // a single membership selects itself; a stale selection is dropped
      const sel = getSession().tenantId;
      if (sel && !m.memberships.some((x) => x.tenantId === sel)) setTenant(null);
      if (!m.principal && m.memberships.length === 1) {
        setTenant(m.memberships[0]!.tenantId);
        m = await api<Me>("GET", "/api/me");
      }
      setMe(m);
      if (m.principal) await refreshEvents().catch(() => setEvents([]));
    } catch {
      setMe(null);
    } finally {
      setReady(true);
    }
  }, [refreshEvents]);

  useEffect(() => {
    void refresh();
    return onSession(() => {
      setTok(getSession().token);
      void refresh();
    });
  }, [refresh]);

  const can = (a: Action, evId?: string) => {
    const p = me?.principal;
    if (!p) return false;
    return policyCan(
      { kind: p.kind, role: p.role, eventScopes: p.eventScopes, mfa: p.mfa },
      a,
      evId ? { eventId: evId } : {},
    ).allow;
  };

  return (
    <Ctx.Provider
      value={{
        token,
        me,
        events,
        eventId,
        setEventId,
        refresh,
        refreshEvents,
        can,
        edition: edition ?? "selfhosted",
        ready,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useApp(): AppState {
  const v = useContext(Ctx);
  if (!v) throw new Error("AppProvider missing");
  return v;
}
