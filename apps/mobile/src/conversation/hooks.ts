// Live queries for the conversation screens (PowerSync re-runs them when the synced tables change):
// `note_entries` (own_notes / team_notes buckets), `team_conversations` (team_view), own `leads`.
import { setMe } from "../photos/store";
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@powersync/react-native";
import { NoteRepo, type LeadRow, type NoteRow } from "@leadfair/capture-core";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { useEvent } from "../hooks";
import {
  cachedTeamMembers,
  cachedUserId,
  refreshTeamMembers,
  refreshUserId,
  sharedLegacy,
  type TeamMembers,
} from "./service";
import { isMine, logEntries, personLabel, teamSections, teamStrip, topicOf, type Me, type TeamRowData } from "./model";

/** Who I am for "own entry" / "my conversations": the login's user id (from the sync token) + its label. */
export function useMe(): Me {
  const s = useSession();
  const [userId, setUserId] = useState<string | null>(null);
  useEffect(() => {
    if (!s.local || !s.device) return;
    let live = true;
    void cachedUserId(s.local, s.label).then((id) => live && id && setUserId(id));
    void refreshUserId(s.local, s.apiBase, s.label, s.device.id).then((id) => live && setUserId(id));
    return () => {
      live = false;
    };
  }, [s.local, s.device, s.apiBase, s.label]);
  return useMemo(() => ({ userId, label: s.label }), [userId, s.label]);
}

export function useNoteRepo(): NoteRepo | null {
  const s = useSession();
  return useMemo(
    () => (s.device ? new NoteRepo(s.device, { authorLabel: s.label || undefined }) : null),
    [s.device, s.label],
  );
}

/** The log of one conversation, in creation-HLC order, with pending (not uploaded) and own marks. */
export function useNoteLog(leadId: string) {
  const s = useSession();
  const { t: tr } = useI18n();
  const me = useMe();
  const rows = useQuery<NoteRow>("SELECT * FROM note_entries WHERE lead_id = ? ORDER BY hlc, id", [leadId]).data;
  const pendingRows = useQuery<{ id: string }>(
    "SELECT json_extract(data, '$.id') AS id FROM ps_crud WHERE json_extract(data, '$.type') = 'note_entries'",
  ).data;
  const [shared, setShared] = useState<Set<string>>(new Set());
  const sharedKey =
    useQuery<{ v: string | null }>("SELECT value AS v FROM local_kv WHERE id = 'conversation.shared'").data[0]?.v ?? "";
  useEffect(() => {
    if (!s.local) return;
    void sharedLegacy(s.local).then(setShared);
  }, [s.local, sharedKey]);
  const entries = useMemo(
    () =>
      logEntries(rows, {
        me,
        pending: new Set(pendingRows.map((p) => p.id)),
        youLabel: tr("note.you"),
        unknownLabel: tr("conversation.colleague"),
      }),
    [rows, pendingRows, me, tr],
  );
  return { entries, shared, me };
}

export interface ConversationHeader {
  id: string;
  own: boolean;
  /** live = still a conversation (not discarded / erased / gone from the phone) */
  live: boolean;
  personName: string | null;
  company: string | null;
  ownerLabel: string | null;
  topic: string | null;
  capturedAt: string | null;
  eventId: string | null;
  /** the phone knows this conversation (own lead, team view, or the hint/picker that opened it) */
  known: boolean;
}

/** Header of a conversation: my own lead (full row) or a colleague's one (team view columns only). */
export function useConversationHeader(
  id: string,
  fallback?: { personName: string | null; ownerLabel: string | null; topic: string | null; capturedAt: string | null },
): ConversationHeader {
  const me = useMe();
  const { t: tr } = useI18n();
  const lead =
    useQuery<LeadRow & { intention: string | null; owner_label: string | null; owner_user_id: string | null }>(
      "SELECT * FROM leads WHERE id = ?",
      [id],
    ).data[0] ?? null;
  const team =
    useQuery<TeamRowData & { event_id: string }>("SELECT * FROM team_conversations WHERE id = ?", [id]).data[0] ?? null;
  const { questionnaire } = useEvent(lead?.event_id ?? team?.event_id ?? null);
  return useMemo(() => {
    if (lead) {
      const name = [lead.first_name, lead.last_name].filter(Boolean).join(" ") || null;
      // my own conversation says "You", not the login label
      const owner = isMine(
        { owner_user_id: lead.owner_user_id ?? null, owner_label: lead.owner_label ?? lead.captured_by },
        me,
      )
        ? tr("note.you")
        : personLabel(lead.owner_label ?? lead.captured_by);
      return {
        id,
        own: true,
        known: true,
        live: !lead.deleted_at,
        personName: name,
        company: lead.company,
        ownerLabel: owner,
        topic: topicOf(lead, questionnaire),
        capturedAt: lead.captured_at,
        eventId: lead.event_id,
      };
    }
    if (team)
      return {
        id,
        own: false,
        known: true,
        live: true,
        personName: team.person_name,
        company: team.company,
        ownerLabel: isMine(team, me) ? tr("note.you") : personLabel(team.owner_label),
        topic: team.intention,
        capturedAt: team.captured_at,
        eventId: team.event_id,
      };
    return {
      id,
      own: false,
      known: !!fallback,
      live: !!fallback,
      personName: fallback?.personName ?? null,
      company: null,
      topic: fallback?.topic ?? null,
      capturedAt: fallback?.capturedAt ?? null,
      eventId: null,
      ownerLabel: personLabel(fallback?.ownerLabel),
    };
  }, [id, lead, team, questionnaire, fallback, me, tr]);
}

// @relation(US-216, scope=range_start)
/** The Team tab's sections for the active event. */
export function useTeamSections(eventId: string | null, query: string) {
  const me = useMe();
  const { lang } = useI18n();
  const rows = useQuery<TeamRowData>(
    "SELECT id, person_name, company, owner_user_id, owner_label, intention, captured_at FROM team_conversations WHERE event_id = ? ORDER BY captured_at DESC",
    [eventId ?? ""],
  ).data;
  const counts = useQuery<{ lead_id: string; n: number }>(
    "SELECT lead_id, count(*) AS n FROM note_entries WHERE event_id = ? GROUP BY lead_id",
    [eventId ?? ""],
  ).data;
  const noteCounts = useMemo(() => new Map(counts.map((c) => [c.lead_id, c.n])), [counts]);
  const collator = useMemo(() => {
    try {
      return new Intl.Collator(lang).compare;
    } catch {
      return undefined;
    }
  }, [lang]);
  // @relation(US-216-AC5, US-356, scope=range_start)
  // D28: the member strip above the list (API members, cached for offline; per-person counts only)
  const s = useSession();
  // @relation(US-216-AC5, US-356, scope=range_end)
  const [team, setTeam] = useState<TeamMembers>({ members: [], perPerson: false });
  useEffect(() => {
    if (!s.local || !eventId) return;
    let live = true;
    void cachedTeamMembers(s.local, eventId).then((v) => live && setTeam(v));
    void refreshTeamMembers(s.local, s.apiBase, eventId).then((v) => live && setTeam(v));
    return () => {
      live = false;
    };
  }, [s.local, s.apiBase, eventId]);
  // avatars drawn with me=true resolve my own photo through this identity
  useEffect(() => setMe(me), [me]);
  // @relation(US-356, scope=range_start)
  // the group headers' counts follow the same rule as the strip (D28)
  const sections = useMemo(
    () => teamSections(rows, { me, query, noteCounts, perPerson: team.perPerson, ...(collator ? { collator } : {}) }),
    [rows, me, query, noteCounts, collator, team.perPerson],
  );
  // @relation(US-356, scope=range_end)
  const strip = useMemo(
    () => teamStrip(team.members, rows, { me, perPerson: team.perPerson, ...(collator ? { collator } : {}) }),
    [team, rows, me, collator],
  );
  return { sections, total: rows.length, strip };
}
// @relation(US-216, scope=range_end)
