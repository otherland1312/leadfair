// @relation(US-219-AC2, scope=file)
// A row of the booth list (lead-list-item.md): the cropped card thumbnail (1.6) or
// initials, the name (provisional on-device name in italics with "?"), company · time or "needs
// 2 answers", the sync pill in the one vocabulary (incl. the calm "CRM paused"), the contact-type icon as a small
// neutral symbol (XG-TR-5), and the rating as a small quiet badge beside it (nothing when unrated); tapping the badge
// opens the list's compact A/B/C picker (D27: desk mode, the evening). Delete: swipe left reveals a Delete button; the
// visible "⋯" button is its twin, and screen readers get a "Delete" action.
// Composed from DS parts (PressableBase, SyncStatus) because the DS LeadListItem has no thumbnail or
// paused state yet.
import { useMemo, useRef } from "react";
import { Animated, PanResponder, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { layoutIntent } from "../components/layoutIntent";
import { Icon } from "../components/Icon";
import { CONTACT_TYPE, type ContactType, type RatingConfig, type SyncState } from "@leadfair/design-tokens/vocab";
import { RatingBadge } from "../components/RatingBadge";
import { KnownBadge } from "../components/KnownBadge";
import { PressableBase } from "../components/PressableBase";
import { SyncStatus } from "../components/SyncStatus";
import { sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import type { RowTitle } from "./day";
import { CardThumb } from "./CardThumb";

export interface LeadRowProps {
  id: string;
  title: RowTitle;
  meta: string;
  /** the capture flow's card ref (capture_meta.image_uri) and the lead's own card image */
  imageRef: string | null;
  cardImage: string | null;
  state: SyncState;
  under?: SyncState;
  missing: number;
  rating: string | null;
  /** D29: the event's rating setting (the badge shows its labels; switched off = no badge) */
  ratingScale?: RatingConfig;
  // @relation(US-219-AC2, scope=range_start)
  /** the badge opens the rating picker (D27); absent for a lead that is not on the phone as a row (parked) */
  onRatePress?: () => void;
  // @relation(US-219-AC2, scope=range_end)
  contactType: string | null;
  /** a desk capture matched to my earlier conversation, not decided yet (the list header offers the match) */
  known?: boolean;
  reason?: string;
  onOpen: () => void;
  onMore: () => void;
  onDelete: () => void;
}

export function LeadRow(p: LeadRowProps) {
  const t = useTheme();
  const { t: tr, lang } = useI18n();
  const c = t.color;
  const s = sizes(t);
  const reveal = t.touch.hero;
  const x = useRef(new Animated.Value(0)).current;
  const opened = useRef(false);
  const settle = (to: number) => {
    opened.current = to !== 0;
    Animated.timing(x, { toValue: to, duration: t.timing.statusCrossfade, useNativeDriver: true }).start();
  };
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponderCapture: (_, g) => Math.abs(g.dx) > 12 && Math.abs(g.dx) > Math.abs(g.dy) * 2,
        onPanResponderMove: (_, g) =>
          x.setValue(Math.max(-reveal * 1.2, Math.min(0, g.dx + (opened.current ? -reveal : 0)))),
        onPanResponderRelease: (_, g) => settle(g.dx + (opened.current ? -reveal : 0) < -reveal / 2 ? -reveal : 0),
        onPanResponderTerminationRequest: () => false,
        onPanResponderTerminate: () => settle(opened.current ? -reveal : 0),
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [reveal],
  );
  const name = p.title.text;
  const words = p.title.provisional ? `${name}?` : name;
  const type = (p.contactType ?? "prospect") as ContactType;
  const typeSpec = CONTACT_TYPE[type];
  return (
    <View testID={`row-${p.id}`} style={{ backgroundColor: c.danger }}>
      <View style={{ position: "absolute", right: 0, top: 0, bottom: 0, width: reveal, alignItems: "stretch" }}>
        <PressableBase
          testID={`row-delete-${p.id}`}
          size="booth"
          accessibilityLabel={`${tr("list.row.delete")}: ${name}`}
          onPress={() => {
            settle(0);
            p.onDelete();
          }}
          style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: t.space[1] }}
        >
          <Icon name="trash-outline" size={s.icon.md} color={c.onDanger} />
          <Text style={{ ...typeRole(t, "caption", "semibold"), color: c.onDanger }}>{tr("list.row.delete")}</Text>
        </PressableBase>
      </View>
      <Animated.View
        {...pan.panHandlers}
        style={{
          transform: [{ translateX: x }],
          backgroundColor: c.surface,
          borderBottomWidth: t.borderWidth.hairline,
          borderBottomColor: c.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <PressableBase
            testID={`lead-${p.id}`}
            size="none"
            pressed="fill"
            accessibilityLabel={`${words}, ${p.meta}`}
            accessibilityActions={[{ name: "delete", label: tr("list.row.delete") }]}
            onAccessibilityAction={p.onDelete}
            onPress={() => (opened.current ? settle(0) : p.onOpen())}
            onLongPress={p.onMore}
            style={{
              flex: 1,
              minHeight: s.rowMin,
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[3],
              paddingVertical: t.space[2],
              paddingLeft: t.rhythm.insetScreen,
              borderLeftWidth: p.state === "needs" && p.reason ? s.errorBar : 0,
              borderLeftColor: c.statusNeeds,
            }}
          >
            <CardThumb
              testID={`thumb-${p.id}`}
              imageRef={p.imageRef}
              fallback={p.cardImage}
              placeholder={
                <View
                  style={{
                    width: s.avatar,
                    height: s.avatar,
                    borderRadius: s.avatar / 2,
                    backgroundColor: c.surfaceSunken,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {p.title.placeholder ? (
                    <Icon
                      name={p.title.placeholder === "badge" ? "qr-code-outline" : "card-outline"}
                      size={s.icon.md}
                      color={c.muted}
                    />
                  ) : (
                    <Text style={{ ...typeRole(t, "support", "bold"), color: c.text }}>{initials(name)}</Text>
                  )}
                </View>
              }
            />
            <View style={{ flex: 1, gap: t.space[1] / 2 }}>
              <Text
                nativeID={layoutIntent("trunc")}
                testID={`title-${p.id}`}
                numberOfLines={1}
                style={{
                  ...typeRole(t, "body", "semibold"),
                  color: p.title.provisional || p.title.placeholder ? c.muted : c.text,
                  fontStyle: p.title.provisional ? "italic" : "normal",
                }}
              >
                {words}
              </Text>
              <Text
                nativeID={layoutIntent("trunc")}
                numberOfLines={2}
                style={{ ...typeRole(t, "caption"), color: c.muted }}
              >
                {p.reason ?? p.meta}
              </Text>
            </View>
            <View style={{ alignItems: "flex-end", gap: t.space[1] }}>
              <SyncStatus
                state={p.state}
                count={p.state === "needs" ? p.missing : undefined}
                under={p.under}
                testID={`sync-${p.id}`}
              />
              <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
                {p.known ? <KnownBadge testID={`row-known-${p.id}`} /> : null}
                <RatingBadge
                  testID={`row-rating-${p.id}`}
                  value={p.rating}
                  onPress={p.onRatePress}
                  {...(p.ratingScale ? { scale: p.ratingScale } : {})}
                />
                {p.contactType && type !== "prospect" ? (
                  <Icon
                    testID={`type-${p.id}`}
                    accessibilityLabel={typeSpec.word[lang]}
                    name={typeSpec.icon.native as keyof typeof Ionicons.glyphMap}
                    size={s.icon.md}
                    color={c.muted}
                  />
                ) : null}
              </View>
            </View>
          </PressableBase>
          <PressableBase
            testID={`row-more-${p.id}`}
            size="min"
            accessibilityLabel={tr("list.row.more", { name })}
            onPress={p.onMore}
            style={{ alignItems: "center", justifyContent: "center", alignSelf: "stretch" }}
          >
            <Icon name="ellipsis-vertical" size={s.icon.md} color={c.muted} />
          </PressableBase>
        </View>
      </Animated.View>
    </View>
  );
}

function initials(name: string): string {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .slice(0, 2)
      .join("")
      .toUpperCase() || "?"
  );
}
