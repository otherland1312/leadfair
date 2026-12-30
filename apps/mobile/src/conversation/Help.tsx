// @relation(US-247, scope=file)
// "Need help at the booth": one tap + optional topic, to everyone on duty (default) or chosen colleagues
// (the event team strip, several). Queued like every write (offline: "not sent yet" until the upload took it).
// The receiving side (notification, "On my way", the sender's "Jonas is on the way") lives in TeamHost.
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { askForHelp } from "@leadfair/capture-core";
import { BottomSheet } from "../components/BottomSheet";
import { Button } from "../components/Button";
import { Chip } from "../components/Chip";
import { TextField } from "../components/TextField";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { haptic } from "../haptics";
import { typeRole, useTheme } from "../theme";
import { MemberStrip } from "./MemberStrip";
import { useMe } from "./hooks";
import { handoverTargets, useTeamMembers } from "./HandOver";

export function HelpSheet(p: { open: boolean; onClose: () => void; eventId: string | null; leadId?: string | null }) {
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const me = useMe();
  const team = useTeamMembers(p.eventId);
  const targets = useMemo(() => handoverTargets(team.members, me), [team.members, me]);
  const [all, setAll] = useState(true);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [topic, setTopic] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!p.open) {
      setAll(true);
      setPicked(new Set());
      setTopic("");
      setFailed(false);
    }
  }, [p.open]);
  const ready = all || picked.size > 0;
  const send = async () => {
    if (!s.device || !p.eventId || !ready) return;
    setBusy(true);
    try {
      await askForHelp(s.device, {
        eventId: p.eventId,
        leadId: p.leadId ?? null,
        topic,
        targets: all ? null : [...picked],
        me: { userId: me.userId, label: me.label },
      });
      haptic("success");
      p.onClose();
    } catch {
      haptic("error");
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <BottomSheet open={p.open} onClose={p.onClose} title={tr("help.title")} testID="help-sheet">
      <View style={{ flexDirection: "row", gap: t.space[2] }}>
        <Chip testID="help-all" label={tr("help.all")} selected={all} onPress={() => setAll(true)} />
        <Chip testID="help-pick" label={tr("help.pick")} selected={!all} onPress={() => setAll(false)} />
      </View>
      {!all ? (
        targets.length ? (
          <MemberStrip
            testID="help-strip"
            prefix="help-member"
            inset={0}
            entries={targets}
            selected={picked}
            onPress={(e) =>
              setPicked((cur) => {
                const n = new Set(cur);
                if (n.has(e.key)) n.delete(e.key);
                else n.add(e.key);
                return n;
              })
            }
            actionLabel={(name) => tr("help.member", { name })}
          />
        ) : (
          <Text style={{ ...typeRole(t, "support"), color: c.muted }}>{tr("handover.noteam")}</Text>
        )
      ) : null}
      <TextField
        testID="help-topic"
        label={tr("help.topic")}
        placeholder={tr("help.topic.placeholder")}
        value={topic}
        onChange={setTopic}
        maxLength={200}
        autoCapitalize="sentences"
      />
      {failed ? (
        <Text testID="help-failed" style={{ ...typeRole(t, "caption", "semibold"), color: c.danger }}>
          {tr("help.failed")}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: t.space[3] }}>
        <Button testID="help-cancel" label={tr("handover.cancel")} variant="secondary" flex={1} onPress={p.onClose} />
        <Button
          testID="help-send"
          label={tr("help.send")}
          disabled={!ready}
          loading={busy}
          flex={1}
          onPress={() => void send()}
        />
      </View>
    </BottomSheet>
  );
}
