// @relation(US-331, US-207-AC2, US-207-AC3, US-213, US-206, US-211, US-303, US-219-AC2, US-218, US-205, US-303-AC2, scope=file)
// The lead list, titled with the leadfair logo lockup (brand.md; the event is the subtitle) (flow c): the end-of-day verdict pinned on top in a reserved slot; offline it says
// the banner's sentence, never pushing the list; "Type in" / "No scan" as labelled entries
// ; today's unfinished conversations as a sheet; "Needs you" grouped on top with
// "needs 2 answers" rows opening at the missing step; card thumbnails and provisional names;
// a quiet rating badge per row that opens a compact picker with the event's levels (D27; unrated:
// "Rate the conversation" in the row's "⋯" sheet; D29: none of it when the event switched the rating off) + type icon; delete by swipe or the "⋯" twin with a case-specific
// confirmation and Undo; in-app reminders. Works the same online and offline.
import { useEffect, useMemo, useState } from "react";
import { Alert, SectionList, Text, View } from "react-native";
import { router } from "expo-router";
import { dismissIssues, retryParked, type LeadListItem as Item } from "@leadfair/capture-core";
import { Screen } from "../../src/components/Screen";
import { EmptyState } from "../../src/components/EmptyState";
import { Button } from "../../src/components/Button";
import { BottomSheet, ConfirmSheet } from "../../src/components/BottomSheet";
import { Toast, ToastHost, type ToastModel } from "../../src/components/Toast";
import { RatingPicker } from "../../src/components/RatingBadge";
import { useEvent } from "../../src/hooks";
import { useSession } from "../../src/session";
import { useI18n, type MessageKey } from "../../src/i18n";
import { haptic } from "../../src/haptics";
import { typeRole, useTheme } from "../../src/theme";
import {
  boothState,
  deleteCase,
  firstMissingStep,
  groupList,
  missingOf,
  rowState,
  rowTitle,
  underState,
  unfinishedRows,
  type UnfinishedRow,
} from "../../src/reminders/day";
import {
  announceDeleted,
  pendingDeletes,
  useBadgeNotFound,
  useBoothDay,
  useCaptureMeta,
  useDeleted,
  useNoScanIds,
  usePendingDeleteIds,
  useUnfinishedRequest,
} from "../../src/reminders/hooks";
import { VerdictLine } from "../../src/reminders/VerdictLine";
import { LeadRow } from "../../src/reminders/LeadRow";
import { UnfinishedSheet } from "../../src/reminders/UnfinishedSheet";
import { SamePersonSuggestions, useSamePersonSuggestions } from "../../src/conversation/SamePersonSuggestions";
import { issueOrigin, issueReason } from "../../src/session/issues";
import { HandedToYou } from "../../src/conversation/HandedToYou";
import { HandOverSheet } from "../../src/conversation/HandOver";

/** true only after `on` has stayed true for `ms`: the empty state never flashes between two re-runs. */
function useSettled(on: boolean, ms: number): boolean {
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!on) {
      setSettled(false);
      return;
    }
    const h = setTimeout(() => setSettled(true), ms);
    return () => clearTimeout(h);
  }, [on, ms]);
  return settled;
}

export default function Leads() {
  const s = useSession();
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const { event, rating: ratingScale } = useEvent(s.eventId);
  // one model for the verdict, the rows and Settings; parked leads included; debounced network
  const { items: all, v, online, loaded, parkedIds, sets, parked } = useBoothDay(s.eventId);
  const hidden = usePendingDeleteIds();
  const items = useMemo(() => all.filter((i) => !hidden.has(i.row.id)), [all, hidden]);
  const settled = useSettled(loaded && items.length === 0, 400);
  const meta = useCaptureMeta(s.eventId);
  const noScan = useNoScanIds();
  const groups = useMemo(() => groupList(items), [items]);
  const unfinished = useMemo(() => unfinishedRows(items), [items]);
  // @relation(US-209-AC2, scope=range_start)
  // Card scans the server linked to an earlier conversation of mine ("Same person as …? Link")
  const samePerson = useSamePersonSuggestions(items);
  // @relation(US-209-AC2, scope=range_end)
  // desk captures with an open match carry the "known" badge in their row
  const knownIds = useMemo(() => new Set(samePerson.map((x) => x.leadId)), [samePerson]);
  // badge IDs the badge service cannot resolve say so (take the card or type the name)
  const badgeNotFound = useBadgeNotFound(s.eventId, items);
  const [sheet, setSheet] = useState(false);
  const [docked, setDocked] = useState(false);
  // opened from inside the app only (camera Done docked, reminders), never by a deep-link parameter
  useUnfinishedRequest((how) => {
    setDocked(how === "docked");
    setSheet(true);
  });
  const [more, setMore] = useState<Item | null>(null);
  const [rateFor, setRateFor] = useState<Item | null>(null);
  // @relation(US-241, scope=range_start)
  // D30: "Hand to…" from the row's "⋯" sheet
  const [handFor, setHandFor] = useState<Item | null>(null);
  // @relation(US-241, scope=range_end)
  const [confirm, setConfirm] = useState<Item | null>(null);
  const [toast, setToast] = useState<ToastModel | null>(null);
  const [deleted, clearDeleted] = useDeleted();

  const words = {
    checking: tr("list.row.checking"),
    offline: tr("lead.namefollows"),
    newLead: tr("list.row.new"),
    badge: (n: string) => tr("list.row.badge", { n }),
  };
  const titleOf = (i: Item) => rowTitle(i.row, meta.get(i.row.id) ?? null, { online }, words);
  const openLead = (i: Item) =>
    router.push(`/lead/${i.row.id}${i.row.completed_at ? "" : `?step=${firstMissingStep(i)}`}`);
  const openUnfinished = (r: UnfinishedRow) => {
    setSheet(false);
    router.push(`/lead/${r.id}?step=${r.step}`);
  };

  // a delete (here or on the lead screen): "Lead deleted" with Undo for 5 s
  useEffect(() => {
    if (!deleted || Date.now() - deleted.at > t.motion.duration.undoWindow) return;
    const d = deleted;
    setToast({
      id: `del-${d.id}`,
      kind: "capture",
      title: tr("list.deleted"),
      ...(d.undoable
        ? {
            action: {
              label: tr("ds.undo"),
              onPress: () => {
                if (s.repo) pendingDeletes(s.repo, t.motion.duration.undoWindow).undo(d.id);
                setToast(null);
              },
            },
          }
        : {}),
    });
    clearDeleted();
  }, [deleted, clearDeleted, s.repo, t.motion.duration.undoWindow, tr]);
  const doDelete = async (i: Item) => {
    setConfirm(null);
    if (!s.repo) return;
    haptic("warning");
    // Undo for the full 5 s in every case: hidden now, the tombstone follows when the window closes
    pendingDeletes(s.repo, t.motion.duration.undoWindow).delete(i.row.id);
    announceDeleted(i.row.id, true);
  };
  const openParked = (leadId: string) => {
    const p = parked.find((x) => x.leadId === leadId);
    // parked by the phone (session ended / no connection): say why; it goes out by itself after sign-in / reconnect
    if (p && issueOrigin(p.code, p.reason) !== "server") {
      const r = issueReason({ lead_id: p.leadId, code: p.code, reason: p.reason }, s.label);
      Alert.alert(tr(r.key, r.params));
      return;
    }
    Alert.alert(tr("reason.rejected", { reason: p?.reason ?? "" }), undefined, [
      { text: tr("lead.retry"), onPress: () => s.repo && void retryParked(s.repo, leadId) },
      { text: tr("lead.dismiss"), style: "destructive", onPress: () => s.repo && void dismissIssues(s.repo, leadId) },
    ]);
  };
  const reasonOf = (i: Item) => {
    const p = parked.find((x) => x.leadId === i.row.id);
    const issue =
      sets.issueRows.find((r) => r.lead_id === i.row.id) ??
      sets.parkedHere.get(i.row.id) ??
      (p ? { lead_id: p.leadId, code: p.code, reason: p.reason } : undefined);
    if (issue) {
      const r = issueReason(issue, s.label);
      return tr(r.key, r.params);
    }
    if ((i.row.conflicts ?? 0) > 0) return tr("reason.conflict");
    if (badgeNotFound.has(i.row.id)) return tr("reason.badgeNotFound");
    if (boothState(i) === "crmerror") return tr("reason.crm"); // the office's job, said plainly
    // @relation(US-206-AC2, scope=range_start)
    if (boothState(i) === "csvonly") return tr("reason.csvonly"); // no matching CRM account
    // @relation(US-206-AC2, scope=range_end)
    return undefined;
  };
  const metaOf = (i: Item) => {
    const d = new Date(i.row.captured_at);
    const time =
      d.toDateString() === new Date().toDateString()
        ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
        : d.toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" });
    const title = titleOf(i);
    const m = missingOf(i);
    // the count sits here, the pill stays short ("Needs you") so names keep their room; no-scan marked
    return [
      m > 0 && !i.row.completed_at ? tr("reason.required", { n: m }) : null,
      noScan.has(i.row.id) ? tr("list.row.noscan") : null,
      i.row.company && title.text !== i.row.company ? i.row.company : null,
      time,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const sections = [
    ...(groups.needs.length
      ? [{ key: "needs", title: tr("list.group.needs", { n: groups.needs.length }), data: groups.needs }]
      : []),
    ...(groups.rest.length
      ? [{ key: "rest", title: groups.needs.length ? tr("list.group.rest") : null, data: groups.rest }]
      : []),
  ];

  // @relation(US-207-AC2, US-207-AC3, scope=range_start)
  return (
    <Screen title={tr("list.title")} titleTestID="list-title" brand subtitle={event?.name}>
      {/* one sentence in a reserved slot: offline it is the banner's sentence, so nothing covers or contradicts it
          and the list below never moves */}
      <View testID="verdict-slot" style={{ minHeight: t.touch.booth }}>
        <VerdictLine
          v={v}
          onNeeds={() => {
            setDocked(false);
            setSheet(true);
          }}
        />
      </View>
      <SectionList
        sections={sections}
        keyExtractor={(i) => i.row.id}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={{ paddingBottom: t.touch.hero * 2 }}
        ListHeaderComponent={
          <View>
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                gap: t.space[2],
                paddingHorizontal: t.rhythm.insetScreen,
                paddingVertical: t.space[3],
              }}
            >
              <Button
                testID="list-typein"
                variant="secondary"
                size="min"
                icon="create-outline"
                label={tr("list.typein")}
                onPress={() => router.push("/lead/new")}
              />
              <Button
                testID="list-noscan"
                variant="secondary"
                size="min"
                icon="chatbubble-outline"
                label={tr("list.noscan")}
                onPress={() => router.push("/lead/new?mode=noscan")}
              />
              {unfinished.length ? (
                <Button
                  testID="list-unfinished"
                  variant="ghost"
                  size="min"
                  icon="layers-outline"
                  label={tr("list.unfinished", { n: unfinished.length })}
                  onPress={() => {
                    setDocked(false);
                    setSheet(true);
                  }}
                />
              ) : null}
            </View>
            <SamePersonSuggestions list={samePerson} />
            <HandedToYou />
          </View>
        }
        renderSectionHeader={({ section }) =>
          section.title ? (
            <Text
              testID={`group-${section.key}`}
              accessibilityRole="header"
              style={{
                ...typeRole(t, "label", "semibold"),
                color: section.key === "needs" ? c.statusNeeds : c.muted,
                paddingHorizontal: t.rhythm.insetScreen,
                paddingTop: t.space[3],
                paddingBottom: t.space[1],
              }}
            >
              {section.title}
            </Text>
          ) : null
        }
        ListEmptyComponent={
          !settled ? undefined : (
            <EmptyState
              icon="id-card-outline"
              title={tr("list.empty")}
              body={tr("list.empty.sub")}
              cta={{ label: tr("list.empty.cta"), onPress: () => router.push("/scan") }}
            />
          )
        }
        renderItem={({ item }) => {
          const state = rowState(item);
          return (
            <LeadRow
              id={item.row.id}
              title={titleOf(item)}
              meta={metaOf(item)}
              imageRef={meta.get(item.row.id)?.image_uri ?? null}
              cardImage={item.row.card_image}
              state={state}
              under={state === "needs" ? underState(item) : undefined}
              missing={0}
              rating={item.row.rating ?? null}
              ratingScale={ratingScale}
              onRatePress={
                parkedIds.has(item.row.id) || !s.repo || !ratingScale.enabled ? undefined : () => setRateFor(item)
              }
              contactType={item.row.contact_type ?? null}
              known={knownIds.has(item.row.id)}
              reason={reasonOf(item)}
              onOpen={() => (parkedIds.has(item.row.id) ? openParked(item.row.id) : openLead(item))}
              onMore={() => setMore(item)}
              onDelete={() => setConfirm(item)}
            />
          );
        }}
      />
      <UnfinishedSheet
        open={sheet && (!docked || unfinished.length > 0)}
        docked={docked}
        ratingOn={ratingScale.enabled}
        rows={unfinished}
        titleOf={(r) => titleOf(r.item)}
        imageOf={(id) => ({
          ref: meta.get(id)?.image_uri ?? null,
          card: items.find((i) => i.row.id === id)?.row.card_image ?? null,
        })}
        onOpen={openUnfinished}
        onClose={() => setSheet(false)}
      />
      <BottomSheet
        open={!!more}
        onClose={() => setMore(null)}
        title={more ? titleOf(more).text : ""}
        testID="row-sheet"
      >
        <Button
          testID="row-sheet-open"
          variant="secondary"
          icon="open-outline"
          label={tr("list.row.open")}
          onPress={() => {
            const i = more;
            setMore(null);
            if (i) openLead(i);
          }}
        />
        {more && !parkedIds.has(more.row.id) && s.repo && ratingScale.enabled ? (
          <Button
            testID="row-sheet-rate"
            variant="secondary"
            icon="star-outline"
            label={tr("list.row.rate")}
            onPress={() => {
              const i = more;
              setMore(null);
              setRateFor(i);
            }}
          />
        ) : null}
        {more && !parkedIds.has(more.row.id) && s.device ? (
          <Button
            testID="row-sheet-handover"
            variant="secondary"
            icon="arrow-redo-outline"
            label={tr("handover.action")}
            onPress={() => {
              const i = more;
              setMore(null);
              setHandFor(i);
            }}
          />
        ) : null}
        <Button
          testID="row-sheet-delete"
          variant="danger-secondary"
          icon="trash-outline"
          label={tr("lead.delete")}
          onPress={() => {
            const i = more;
            setMore(null);
            setConfirm(i);
          }}
        />
      </BottomSheet>
      <RatingPicker
        scale={ratingScale}
        open={!!rateFor && ratingScale.enabled}
        value={rateFor ? (items.find((i) => i.row.id === rateFor.row.id)?.row.rating ?? null) : null}
        onPick={(r) => rateFor && s.repo && void s.repo.setRating(rateFor.row.id, r).catch(() => {})}
        onClose={() => setRateFor(null)}
      />
      <HandOverSheet
        open={!!handFor}
        onClose={() => setHandFor(null)}
        leadId={handFor?.row.id ?? null}
        eventId={handFor?.row.event_id ?? null}
        onDone={(name, offline) =>
          setToast({
            id: `hand-${Date.now()}`,
            kind: "info",
            title: tr(offline ? "handover.done.offline" : "handover.done", { name }),
          })
        }
      />
      <ConfirmSheet
        testID="delete-confirm"
        open={!!confirm}
        destructive
        title={tr("lead.delete.title")}
        body={confirm ? tr(`lead.delete.${deleteCase(confirm.row)}` as MessageKey) : ""}
        cancelLabel={tr("lead.delete.cancel")}
        confirmLabel={tr("lead.delete")}
        onCancel={() => setConfirm(null)}
        onConfirm={() => confirm && void doDelete(confirm)}
      />
      <ToastHost bottom={t.space[3]}>
        <Toast toast={toast} onDone={() => setToast(null)} />
      </ToastHost>
    </Screen>
  );
  // @relation(US-207-AC2, US-207-AC3, scope=range_end)
}
