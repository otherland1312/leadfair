// @relation(US-204-AC2, US-211, scope=file)
// Stack sheet (base): the captures of the last 60 s, newest first. Each row says who
// (name, or "Badge ···1234"), the company and the age ("Just now", "12 s ago"), with a 56 dp Undo.
// An undone row stays in place as "<name> removed · Restore" for 10 s, so the rows never move under the
// finger; the confirmation is inside the sheet.
// Motion: the shared SheetFrame (scrim fade, spring slide, drag down to dismiss), like every other sheet.
import { Image, Text, View } from "react-native";
import { font, useTheme } from "../../src/theme";
import { SheetFrame } from "../../src/components/BottomSheet";
import { KnownBadge } from "../../src/components/KnownBadge";
import { PressableBase } from "../../src/components/PressableBase";

export interface StackRow {
  leadId: string;
  label: string;
  detail: string;
  ageMs: number;
  thumb?: string | null;
  /** set while the row is undone and can still be restored */
  removed?: boolean;
  /** a desk capture matched to my earlier conversation (matched later in the list) */
  known?: boolean;
}

export interface StackText {
  title: string;
  empty: string;
  undo: string;
  restore: string;
  removed: (name: string) => string;
  age: (ms: number) => string;
  /** the "known" badge */
  known?: string;
}

export function StackSheet(p: {
  open: boolean;
  rows: StackRow[];
  text: StackText;
  onUndo: (id: string) => void;
  onRestore: (id: string) => void;
  onClose: () => void;
}) {
  const t = useTheme();
  const c = t.color;
  const btn = {
    minHeight: t.touch.booth,
    minWidth: t.touch.booth * 1.6,
    paddingHorizontal: t.space[4],
    borderRadius: t.radius.pill,
    borderWidth: t.borderWidth.control,
    borderColor: c.text,
    alignItems: "center" as const,
    justifyContent: "center" as const,
  };
  return (
    <SheetFrame
      open={p.open}
      onClose={p.onClose}
      testID="stack-sheet"
      scrimTestID="stack-sheet-scrim"
      scrimLabel="Close"
      style={{
        backgroundColor: c.surface,
        borderTopLeftRadius: t.radius.lg,
        borderTopRightRadius: t.radius.lg,
        padding: t.space[4],
        paddingBottom: t.space[8],
        gap: t.space[2],
      }}
    >
      <Text style={{ ...font(t, "md", "bold"), color: c.text }}>{p.text.title}</Text>
      {p.rows.length === 0 ? <Text style={{ ...font(t, "sm"), color: c.muted }}>{p.text.empty}</Text> : null}
      {p.rows.map((r, i) => (
        <View
          key={r.leadId}
          testID={`stack-row-${i}`}
          style={{ flexDirection: "row", alignItems: "center", minHeight: t.touch.booth + t.space[2], gap: t.space[3] }}
        >
          {r.thumb ? (
            <Image
              source={{ uri: r.thumb }}
              style={{
                width: t.touch.booth * 1.6,
                height: t.touch.booth,
                borderRadius: t.radius.sm,
                opacity: r.removed ? 0.4 : 1,
              }}
            />
          ) : null}
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
              <Text
                numberOfLines={1}
                style={{ ...font(t, "md", "semibold"), color: r.removed ? c.muted : c.text, flexShrink: 1 }}
              >
                {r.removed ? p.text.removed(r.label) : r.label}
              </Text>
              {r.known && !r.removed && p.text.known ? (
                <KnownBadge testID={`stack-known-${i}`} label={p.text.known} />
              ) : null}
            </View>
            <Text numberOfLines={1} style={{ ...font(t, "sm"), color: c.muted }}>
              {[r.detail, p.text.age(r.ageMs)].filter(Boolean).join(" · ")}
            </Text>
          </View>
          {r.removed ? (
            <PressableBase
              testID={`stack-restore-${i}`}
              size="none"
              accessibilityLabel={`${p.text.restore}: ${r.label}`}
              onPress={() => p.onRestore(r.leadId)}
              style={btn}
            >
              <Text style={{ ...font(t, "sm", "semibold"), color: c.text }}>{p.text.restore}</Text>
            </PressableBase>
          ) : (
            <PressableBase
              testID={`stack-undo-${i}`}
              size="none"
              accessibilityLabel={`${p.text.undo}: ${r.label}`}
              onPress={() => p.onUndo(r.leadId)}
              style={btn}
            >
              <Text style={{ ...font(t, "sm", "semibold"), color: c.text }}>{p.text.undo}</Text>
            </PressableBase>
          )}
        </View>
      ))}
    </SheetFrame>
  );
}
