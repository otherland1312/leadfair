// Live queries over the local store (PowerSync re-runs them when the tables change).
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@powersync/react-native";
import {
  buildList,
  counters,
  parkedLeads,
  parseJson,
  type EventRow,
  type LeadRow,
  type ParkedLead,
} from "@leadfair/capture-core";
import type { Questionnaire } from "@leadfair/domain";
import { ratingConfigOf } from "@leadfair/design-tokens/vocab";
import { useSession } from "./session";
import { syncSetsOf } from "./session/issues";

export function useEvent(eventId: string | null) {
  const { data } = useQuery<EventRow>("SELECT * FROM events WHERE id = ?", [eventId ?? ""]);
  const row = data[0] ?? null;
  const questionnaire = useMemo(() => (row ? parseJson<Questionnaire | null>(row.questionnaire, null) : null), [row]);
  // D29 (sync contract 1.4): the event's rating setting; not synced yet / older server = the default (on, Hot / Warm / Cold)
  const ratingJson = row?.rating ?? null;
  const rating = useMemo(() => ratingConfigOf(ratingJson), [ratingJson]);
  return { event: row, questionnaire, rating };
}

export function useEvents() {
  return useQuery<EventRow>("SELECT * FROM events ORDER BY starts_on, name").data;
}

export function useSyncSets() {
  const { uploading } = useSession();
  const pending = useQuery<{ id: string }>(
    "SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = 'leads'",
  ).data;
  const issues = useQuery<{ lead_id: string; code: string; reason: string }>(
    "SELECT lead_id, code, reason FROM sync_issues",
  ).data;
  // the phone's own parking (session ended, no connection) is "on this phone"; only the server's rejections are issues
  return useMemo(() => syncSetsOf(pending, issues, uploading), [pending, uploading, issues]);
}

export function useLeadList(eventId: string | null) {
  const { questionnaire } = useEvent(eventId);
  const q = useQuery<LeadRow>(
    "SELECT * FROM leads WHERE event_id = ? AND deleted_at IS NULL ORDER BY captured_at DESC, id DESC",
    [eventId ?? ""],
  );
  // Hold the last settled result while the query re-runs (sync checkpoints, uploads), so the list
  // never drops to an empty frame and flashes the empty state (seen on a phone).
  const settledRef = useRef<{ eventId: string | null; rows: LeadRow[] } | null>(null);
  const busy = q.isLoading || q.isFetching;
  if (!busy || settledRef.current?.eventId !== eventId) {
    if (!busy) settledRef.current = { eventId, rows: q.data };
  }
  const rows = busy && settledRef.current?.eventId === eventId ? settledRef.current.rows : q.data;
  const loaded = settledRef.current?.eventId === eventId;
  const sets = useSyncSets();
  const items = useMemo(() => buildList(rows, questionnaire, sets), [rows, questionnaire, sets]);
  const count = useMemo(() => counters(items, new Date().toISOString()), [items]);
  return { items, counters: count, questionnaire, sets, loaded };
}

export function useLead(id: string) {
  return useQuery<LeadRow>("SELECT * FROM leads WHERE id = ?", [id]).data[0] ?? null;
}

/** Leads the server refused for good, rebuilt from sync_issues: shown as "Fix" with Retry. */
export function useParked(eventId: string | null): ParkedLead[] {
  const { repo } = useSession();
  const issues = useQuery<{ n: number }>("SELECT count(*) AS n FROM sync_issues").data[0]?.n ?? 0;
  const rows = useQuery<{ n: number }>("SELECT count(*) AS n FROM leads").data[0]?.n ?? 0;
  const [parked, setParked] = useState<ParkedLead[]>([]);
  useEffect(() => {
    if (!repo || !eventId) return;
    let live = true;
    void parkedLeads(repo, eventId).then((p) => live && setParked(p));
    return () => {
      live = false;
    };
  }, [repo, eventId, issues, rows]);
  return parked;
}
