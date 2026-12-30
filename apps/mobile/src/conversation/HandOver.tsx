// @relation(US-241, scope=file)
// D30: "Hand to…" a colleague. The sheet shows the event team strip (the D28 member chips; me excluded),
// an optional note and one confirm button. The hand-over is queued like every other write (offline-safe,
// capture-core handOver); the server applies the owner rules and writes the note as a team entry. Until the server
// has taken it the conversation says "Handing to X · sends when online"; a refusal (the colleague cannot own it)
// comes back as a sync issue and is shown with its reason.
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useQuery } from "@powersync/react-native";
import { handOver } from "@leadfair/capture-core";
import { BottomSheet } from "../components/BottomSheet";
import { Button } from "../components/Button";
import { TextField } from "../components/TextField";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { haptic } from "../haptics";
import { typeRole, useTheme } from "../theme";
import { MemberStrip } from "./MemberStrip";
import { useMe } from "./hooks";
import { cachedTeamMembers, isOnline, refreshTeamMembers, type TeamMembers } from "./service";
import { readPhoto } from "@leadfair/design-tokens/avatar";
import { personLabel, type StripEntry, type TeamMember } from "./model";

/** The colleagues a conversation can go to: the event team (API, cached), without me, by name. */
export function handoverTargets(
  members: readonly TeamMember[],
  me: { userId: string | null; label: string },
): (StripEntry & { userId: string; label: string })[] {
  return members
    .filter((m) => m.userId !== me.userId && m.label !== me.label)
    .map((m) => ({
      key: m.userId,
      userId: m.userId,
      label: m.displayName?.trim() || personLabel(m.label) || m.label,
      name: m.displayName?.trim() || personLabel(m.label) || m.label,
      role: m.role,
      me: false,
      count: null,
      photo: readPhoto(m.photo),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function useTeamMembers(eventId: string | null): TeamMembers {
  const s = useSession();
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
  return team;
}

/** The newest queued hand-over of a conversation (still on the phone = not taken by the server yet) and the last refusal. */
export function useHandoverState(leadId: string) {
  const pending =
    useQuery<{ id: string; to_label: string | null }>(
      "SELECT id, to_label FROM handovers WHERE lead_id = ? AND id IN (SELECT json_extract(data, '$.id') FROM ps_crud WHERE json_extract(data, '$.type') = 'handovers') ORDER BY created_at DESC LIMIT 1",
      [leadId],
    ).data[0] ?? null;
  const refused =
    useQuery<{ id: string; reason: string }>(
      "SELECT id, reason FROM sync_issues WHERE lead_id = ? AND json_extract(payload, '$.entity') = 'handover' ORDER BY at DESC LIMIT 1",
      [leadId],
    ).data[0] ?? null;
  return { pending, refused };
}

export function HandOverSheet(p: {
  open: boolean;
  onClose: () => void;
  leadId: string | null;
  eventId: string | null;
  onDone: (name: string, offline: boolean) => void;
}) {
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const me = useMe();
  const team = useTeamMembers(p.eventId);
  const targets = useMemo(() => handoverTargets(team.members, me), [team.members, me]);
  const [pick, setPick] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!p.open) {
      setPick(null);
      setNote("");
      setFailed(false);
    }
  }, [p.open]);
  const chosen = targets.find((x) => x.key === pick) ?? null;
  const confirm = async () => {
    if (!chosen || !s.device || !p.leadId) return;
    setBusy(true);
    try {
      await handOver(s.device, { leadId: p.leadId, toUserId: chosen.userId, toLabel: chosen.name, note });
      haptic("success");
      p.onDone(chosen.name, !isOnline());
      p.onClose();
    } catch {
      haptic("error");
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <BottomSheet open={p.open} onClose={p.onClose} title={tr("handover.title")} testID="handover-sheet">
      <Text style={{ ...typeRole(t, "support", "semibold"), color: c.text }}>{tr("handover.pick")}</Text>
      {targets.length ? (
        <MemberStrip
          testID="handover-strip"
          prefix="handover-member"
          inset={0}
          entries={targets}
          selected={pick}
          onPress={(e) => setPick(e.key)}
          actionLabel={(name) => tr("handover.confirm", { name })}
        />
      ) : (
        <Text testID="handover-noteam" style={{ ...typeRole(t, "support"), color: c.muted }}>
          {tr("handover.noteam")}
        </Text>
      )}
      <TextField
        testID="handover-note"
        label={tr("handover.note")}
        placeholder={tr("handover.note.placeholder")}
        value={note}
        onChange={setNote}
        multiline
        maxLength={5000}
        autoCapitalize="sentences"
      />
      {failed ? (
        <Text
          testID="handover-failed"
          accessibilityLiveRegion="polite"
          style={{ ...typeRole(t, "caption", "semibold"), color: c.danger }}
        >
          {tr("handover.failed")}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: t.space[3] }}>
        <Button
          testID="handover-cancel"
          label={tr("handover.cancel")}
          variant="secondary"
          flex={1}
          onPress={p.onClose}
        />
        <Button
          testID="handover-confirm"
          label={chosen ? tr("handover.confirm", { name: chosen.name }) : tr("handover.confirm.none")}
          disabled={!chosen}
          loading={busy}
          flex={1}
          onPress={() => void confirm()}
        />
      </View>
    </BottomSheet>
  );
}
