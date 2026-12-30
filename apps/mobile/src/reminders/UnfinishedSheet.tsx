// @relation(US-211-AC1, scope=file)
// "Today, unfinished": today's conversations that are not completed, newest first,
// each opening at its first missing step. Opened from the list's unfinished button, the verdict's "Show",
// a reminder, and `/(tabs)?unfinished=1` (the camera's stack/Done).
import { ScrollView, Text, View, useWindowDimensions } from "react-native";
import { Icon } from "../components/Icon";
import { BottomSheet } from "../components/BottomSheet";
import { PressableBase } from "../components/PressableBase";
import { sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import type { RowTitle, UnfinishedRow } from "./day";
import { CardThumb } from "./CardThumb";

export function UnfinishedSheet(p: {
  open: boolean;
  docked?: boolean;
  ratingOn?: boolean;
  rows: UnfinishedRow[];
  titleOf: (r: UnfinishedRow) => RowTitle;
  imageOf: (id: string) => { ref: string | null; card: string | null };
  onOpen: (r: UnfinishedRow) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const { height } = useWindowDimensions();
  const c = t.color;
  const s = sizes(t);
  const todo = (r: UnfinishedRow) =>
    [
      r.step === 0
        ? tr("list.unfinished.contact")
        : r.missing > 0
          ? tr("list.unfinished.needs", { n: r.missing })
          : r.step === 2
            ? tr("list.unfinished.consent")
            : tr("list.unfinished.done"),
      r.rated || p.ratingOn === false ? null : tr("list.unfinished.norating"),
      new Date(r.capturedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    ]
      .filter(Boolean)
      .join(" · ");
  const body = (
    <>
      {p.rows.length === 0 ? (
        <Text style={{ ...typeRole(t, "body"), color: c.muted }}>{tr("list.unfinished.empty")}</Text>
      ) : null}
      <ScrollView style={{ maxHeight: p.docked ? height * 0.3 : height * t.layout.sheetMax * 0.7 }}>
        {p.rows.map((r, i) => {
          const title = p.titleOf(r);
          const img = p.imageOf(r.id);
          return (
            <PressableBase
              key={r.id}
              testID={`unfinished-row-${i}`}
              size="booth"
              pressed="fill"
              accessibilityLabel={`${title.text}, ${todo(r)}`}
              onPress={() => p.onOpen(r)}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: t.space[3],
                paddingVertical: t.space[2],
                borderBottomWidth: t.borderWidth.hairline,
                borderBottomColor: c.border,
              }}
            >
              <CardThumb
                imageRef={img.ref}
                fallback={img.card}
                placeholder={
                  <View
                    style={{
                      width: s.avatar,
                      height: s.avatar,
                      borderRadius: s.avatar / 2,
                      backgroundColor: c.surfaceSunken,
                    }}
                  />
                }
              />
              <View style={{ flex: 1 }}>
                <Text
                  numberOfLines={1}
                  style={{
                    ...typeRole(t, "body", "semibold"),
                    color: title.provisional || title.placeholder ? c.muted : c.text,
                    fontStyle: title.provisional ? "italic" : "normal",
                  }}
                >
                  {title.provisional ? `${title.text}?` : title.text}
                </Text>
                <Text numberOfLines={1} style={{ ...typeRole(t, "caption"), color: c.muted }}>
                  {todo(r)}
                </Text>
              </View>
              <Icon name="chevron-forward" size={s.icon.md} color={c.muted} />
            </PressableBase>
          );
        })}
      </ScrollView>
    </>
  );
  // from the camera's "Done": docked over the bottom of the list, above the tab bar; no scrim, no modal
  if (p.docked) {
    if (!p.open) return null;
    return (
      <View
        testID="unfinished-sheet"
        style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          maxHeight: height * 0.45,
          backgroundColor: c.surface,
          borderTopLeftRadius: t.radius.xl,
          borderTopRightRadius: t.radius.xl,
          borderTopWidth: t.borderWidth.hairline,
          borderColor: c.border,
          zIndex: t.z.sheet,
          ...t.elevation[3].native,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: t.space[4] }}>
          <Text accessibilityRole="header" style={{ ...typeRole(t, "title", "bold"), color: c.text, flex: 1 }}>
            {tr("list.unfinished.title")}
          </Text>
          <PressableBase
            testID="unfinished-sheet-close"
            size="booth"
            accessibilityLabel={tr("ds.close")}
            onPress={p.onClose}
            style={{ alignItems: "center", justifyContent: "center" }}
          >
            <Icon name="close" size={s.icon.lg} color={c.text} />
          </PressableBase>
        </View>
        <View style={{ paddingHorizontal: t.space[4], paddingBottom: t.space[3], gap: t.space[3] }}>{body}</View>
      </View>
    );
  }
  return (
    <BottomSheet open={p.open} onClose={p.onClose} title={tr("list.unfinished.title")} testID="unfinished-sheet">
      {body}
    </BottomSheet>
  );
}
