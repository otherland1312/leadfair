// @relation(US-209-AC2, scope=file)
// "Same person as Anna Becker? Link" in the lead list, for a card scan whose
// fields arrived after the scan. The match is the server's person link (the card got the same `person_id` as my
// earlier conversation on sync: same non-role e-mail, compatible names; reversible on the server). "Link" is the
// picker's "Continue" for a card: the scan stays its own conversation (card photo + AI fields never move),
// and my earlier conversation opens with the note input focused, saying so. "Not now" hides it. Both are remembered
// on the phone (local_kv `samep:<id>`), like the picker that already asked at the booth.
// Desk-mode captures matched on the phone at capture time (local_kv `known:<id>`, no picker at the desk) are
// offered the same way, before the sync; the list row shows the "known" badge until it is decided.
import { useMemo } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@powersync/react-native";
import { kvSet, type LeadListItem } from "@leadfair/capture-core";
import { ConversationHint } from "../components/ConversationHint";
import { Button } from "../components/Button";
import { useSession } from "../session";
import { useI18n } from "../i18n";
import { useTheme } from "../theme";
import { rememberConversation } from "./fallback";
import { samePersonKey, samePersonSuggestions, type SamePersonRow, type SamePersonSuggestion } from "./model";

export function useSamePersonSuggestions(items: readonly LeadListItem[]): SamePersonSuggestion[] {
  const s = useSession();
  const { data } = useQuery<{ id: string }>("SELECT id FROM local_kv WHERE id LIKE 'samep:%'");
  const decided = useMemo(() => new Set(data.map((r) => r.id.slice(6))), [data]);
  // desk-mode captures the phone matched at capture time (no picker at the desk)
  const { data: knownRows } = useQuery<{ id: string; value: string }>(
    "SELECT id, value FROM local_kv WHERE id LIKE 'known:%'",
  );
  const known = useMemo(() => new Map(knownRows.map((r) => [r.id.slice(6), r.value] as const)), [knownRows]);
  return useMemo(
    () =>
      samePersonSuggestions(
        items.map((i) => i.row as unknown as SamePersonRow),
        { eventId: s.eventId, mine: (r) => r.captured_by === (s.label || "booth"), decided, known },
      ),
    [items, s.eventId, s.label, decided, known],
  );
}

export function SamePersonSuggestions({ list }: { list: readonly SamePersonSuggestion[] }) {
  const s = useSession();
  const { t: tr } = useI18n();
  const t = useTheme();
  if (!list.length || !s.repo) return null;
  const db = s.repo.device.db;
  const link = async (x: SamePersonSuggestion) => {
    await kvSet(db, samePersonKey(x.leadId), `linked:${x.otherId}`);
    rememberConversation(x.otherId, { personName: x.name, ownerLabel: null, topic: null, capturedAt: "" });
    router.push(`/conversation/${x.otherId}?focus=1&kept=1` as never);
  };
  return (
    <View testID="samep-list" style={{ paddingHorizontal: t.rhythm.insetScreen, gap: t.space[1] }}>
      {list.slice(0, 3).map((x) => (
        <View
          key={x.leadId}
          testID={`samep-${x.leadId}`}
          style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}
        >
          <View style={{ flex: 1 }}>
            <ConversationHint
              testID="samep-hint"
              text={x.name ? tr("samep.text", { name: x.name }) : tr("samep.text.anon")}
              actionLabel={tr("samep.link")}
              onAction={() => void link(x)}
            />
          </View>
          <Button
            testID="samep-dismiss"
            variant="ghost"
            size="min"
            label={tr("samep.dismiss")}
            onPress={() => void kvSet(db, samePersonKey(x.leadId), "dismissed")}
          />
        </View>
      ))}
    </View>
  );
}
