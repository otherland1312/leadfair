// @relation(US-216, US-216-AC5, US-356, scope=file)
// Team tab (D22): today's conversations of the event team grouped by
// colleague (initials avatar + name), each row person, company, topic chip, time, note count; search by
// name or company at the top (covers every day of the event). Read-only except appending notes: a tap opens
// the conversation's note log with the composer focused. Only the team-view columns exist on the phone
// (`team_conversations`): no score, rating, type, consent or card image can be shown here (XG-TR-4/TR-5).
// No badge on the tab (no performance pressure, XG-TR-6).
// D28: a compact strip of the event team's members (initials, name, role) above the list; a tap shows
// that colleague's conversations today (tap again: everyone). Per-person counts only with the workspace's
// works-council switch. Members come from GET /api/sync/team-members, cached for offline.
import { useState } from "react";
import { SectionList, Text, View } from "react-native";
import { router, usePathname } from "expo-router";
import { Screen } from "../../src/components/Screen";
import { EmptyState } from "../../src/components/EmptyState";
import { SearchField } from "../../src/components/SearchField";
import { useSession } from "../../src/session";
import { useEvent } from "../../src/hooks";
import { useI18n } from "../../src/i18n";
import { typeRole, useTheme } from "../../src/theme";
import { Avatar, TeamRow } from "../../src/conversation/parts";
import { MemberStrip } from "../../src/conversation/MemberStrip";
import { ContactButtons } from "../../src/conversation/Contact";
import { HelpSheet } from "../../src/conversation/Help";
import { useTeamMembers } from "../../src/conversation/HandOver";
import { Button } from "../../src/components/Button";
import { useTeamSections } from "../../src/conversation/hooks";

export default function Team() {
  const s = useSession();
  const t = useTheme();
  const c = t.color;
  const { t: tr } = useI18n();
  const { event } = useEvent(s.eventId);
  const [query, setQuery] = useState("");
  const { sections, strip } = useTeamSections(s.eventId, query);
  const [who, setWho] = useState<string | null>(null);
  const picked = who ? strip.find((e) => e.key === who) : undefined;
  const members = useTeamMembers(s.eventId);
  const pickedMember = picked && !picked.me ? members.members.find((m) => m.userId === picked.key) : undefined;
  const [helpOpen, setHelpOpen] = useState(false);
  // also served as /conversation/team (a stack screen with Back, opened from a conversation's header)
  const inStack = usePathname().startsWith("/conversation");
  const data = sections
    .filter((g) => !picked || g.key === picked.key)
    .map((g) => ({
      key: g.key,
      title: g.mine ? tr("team.mine") : g.ownerLabel,
      mine: g.mine,
      count: g.count,
      data: g.rows,
    }));
  const q = query.trim();
  // @relation(US-248, US-247, US-356, scope=range_start)
  return (
    <Screen
      title={tr("team.title")}
      onBack={inStack ? () => (router.canGoBack() ? router.back() : router.replace("/")) : undefined}
      subtitle={event?.name ? tr("team.subtitle.today", { event: event.name }) : undefined}
    >
      <View style={{ paddingHorizontal: t.rhythm.insetScreen, paddingBottom: t.space[2] }}>
        <SearchField
          testID="team-search"
          value={query}
          onChange={setQuery}
          placeholder={tr("team.search")}
          clearLabel={tr("team.search.clear")}
        />
      </View>
      {s.eventId && strip.length ? (
        <MemberStrip
          testID="team-strip"
          entries={strip}
          selected={picked?.key ?? null}
          onPress={(e) => setWho(picked?.key === e.key ? null : e.key)}
          actionLabel={(name) => tr("team.strip.show", { name })}
        />
      ) : null}
      {s.eventId && pickedMember ? (
        // Call / WhatsApp / Teams the picked colleague (no call note: not started from a conversation)
        <View
          testID="team-member-actions"
          style={{ paddingHorizontal: t.rhythm.insetScreen, paddingBottom: t.space[2] }}
        >
          <ContactButtons
            testID="team-contact"
            member={{ ...pickedMember, name: picked!.name }}
            buttons={members.contactButtons ?? ["phone", "teams"]}
          />
        </View>
      ) : null}
      {s.eventId ? (
        // Ask the event team for help from the Team tab
        <View style={{ flexDirection: "row", paddingHorizontal: t.rhythm.insetScreen, paddingBottom: t.space[2] }}>
          <Button
            testID="team-help"
            variant="secondary"
            size="min"
            icon="hand-left-outline"
            label={tr("help.action")}
            onPress={() => setHelpOpen(true)}
          />
        </View>
      ) : null}
      {!s.eventId ? (
        <EmptyState icon="calendar-outline" title={tr("team.noevent")} body="" testID="team-noevent" />
      ) : (
        <SectionList
          testID="team-list"
          sections={data}
          keyExtractor={(r) => r.id}
          keyboardShouldPersistTaps="handled"
          stickySectionHeadersEnabled={false}
          renderSectionHeader={({ section }) => (
            <View
              testID={`team-group-${section.mine ? "me" : section.key}`}
              accessibilityRole="header"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: t.space[2],
                paddingHorizontal: t.rhythm.insetScreen,
                paddingTop: t.space[4],
                paddingBottom: t.space[2],
                backgroundColor: c.bg,
              }}
            >
              <Avatar
                name={section.title}
                me={section.mine}
                userId={section.mine || section.key.startsWith("label:") ? null : section.key}
                label={section.key.startsWith("label:") ? section.key.slice(6) : null}
              />
              <Text style={{ ...typeRole(t, "support", "semibold"), color: c.text, flex: 1 }}>{section.title}</Text>
              {/* per-person number: only with the switch, like the member strip (D28) */}
              {section.count !== null ? (
                <Text
                  testID={`team-group-count-${section.mine ? "me" : section.key}`}
                  style={{ ...typeRole(t, "caption"), color: c.muted }}
                >
                  {tr("team.count", { n: section.count })}
                </Text>
              ) : null}
            </View>
          )}
          renderItem={({ item }) => (
            <TeamRow row={item} onPress={() => router.push(`/conversation/${item.id}?focus=1`)} />
          )}
          ListEmptyComponent={
            picked ? (
              <EmptyState
                icon="people-outline"
                title={tr("team.member.none", { name: picked.me ? tr("team.strip.you") : picked.name })}
                body=""
                testID="team-member-empty"
              />
            ) : q ? (
              <EmptyState
                icon="search-outline"
                title={tr("team.nohit", { q })}
                body={tr("team.nohit.sub")}
                testID="team-nohit"
              />
            ) : (
              <EmptyState
                icon="people-outline"
                title={tr("team.empty")}
                body={tr("team.empty.sub")}
                testID="team-empty"
              />
            )
          }
        />
      )}
      <HelpSheet open={helpOpen} onClose={() => setHelpOpen(false)} eventId={s.eventId} />
    </Screen>
  );
  // @relation(US-248, US-247, US-356, scope=range_end)
}
