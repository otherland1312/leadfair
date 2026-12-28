// NavCount: "needs you" counts beside Review, CRM errors and Needs owner in the
// navigation. Reads one endpoint, GET /api/console/counts, shape `NavCounts`. Until that
// endpoint exists (404) the hook returns {} and no badge renders; it does not retry in that session.
// Only a route-level 404 (no JSON `error` body, e.g. Hono's default "404 Not Found") means "endpoint missing";
// a 404 with an error body (event out of scope) only hides the badges for that request.
import { useEffect, useState } from "react";
import { api, ApiError } from "../api.ts";
import { useI18n } from "../i18n/index.tsx";

export interface NavCounts {
  review?: number;
  syncErrors?: number;
  needsOwner?: number;
  /** paused Teams channels (teams.manage) */
  teamsBroken?: number;
}
export type NavCountKey = keyof NavCounts;

let endpointMissing = false;

/** Counts for the nav; refetched when `refreshKey` changes (e.g. the path). */
export function useNavCounts(eventId: string | null, refreshKey: string): NavCounts {
  const [counts, setCounts] = useState<NavCounts>({});
  useEffect(() => {
    if (endpointMissing) return;
    let live = true;
    const q = eventId ? `?eventId=${encodeURIComponent(eventId)}` : "";
    api<NavCounts>("GET", `/api/console/counts${q}`)
      .then((c) => live && setCounts(c ?? {}))
      .catch((e) => {
        if (live) setCounts({});
        if (e instanceof ApiError && (e.status === 405 || (e.status === 404 && e.code === "http_404")))
          endpointMissing = true;
      });
    return () => {
      live = false;
    };
  }, [eventId, refreshKey]);
  return counts;
}

/** The badge itself: nothing for 0 / unknown; "99+" above 99; the full sentence for screen readers. */
export function NavCount({ count }: { count: number | undefined }) {
  const { t } = useI18n();
  if (!count || count < 1) return null;
  return (
    <span className="nav-count" aria-label={t("ds.navCount", { n: count })}>
      {count > 99 ? "99+" : count}
    </span>
  );
}
