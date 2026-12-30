// The controls laid over the camera: the top bar (close, event, the one guidance sentence), the camera permission
// panel and the bottom dock (mode switch, stack, shutter, Done, type-in / no-scan / photos).
import { Linking, Text, View } from "react-native";
import { router } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import type { CaptureMode } from "@leadfair/capture-core";
import { Icon } from "../../src/components/Icon";
import { PressableBase } from "../../src/components/PressableBase";
import { ScanButton } from "../../src/components/ScanButton";
import { dockRow } from "../../src/components/model/dock";
import { layoutIntent } from "../../src/components/layoutIntent";
import { useI18n } from "../../src/i18n";
import { font, sizes, useTheme } from "../../src/theme";
import { CoachMark } from "./CoachMark";
import type { FixtureLines } from "./useFixtureSource";

export function CameraTopBar(p: {
  eventName: string;
  onClose: () => void;
  /** the first-launch coach mark replaces the hint */
  coach: boolean;
  allowed: boolean;
  mode: CaptureMode | null;
  holdHint: boolean;
  batchCount: number;
  knownCount: number;
  fixture: FixtureLines | null;
}) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const s = sizes(t);
  const { mode } = p;
  const hint =
    mode === "card"
      ? p.holdHint
        ? tr("scan.cap.hint.hold")
        : tr("scan.cap.hint.card")
      : mode === "batch"
        ? tr("scan.cap.hint.batch")
        : tr("scan.cap.hint.code");
  const small = { ...font(t, "xs"), color: c.onCamera, textAlign: "center" } as const;
  return (
    <View style={{ padding: t.space[4], gap: t.space[3] }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[2] }}>
        <PressableBase
          testID="scan-close"
          accessibilityRole="button"
          accessibilityLabel="Close"
          onPress={p.onClose}
          style={{
            width: t.touch.min,
            height: t.touch.min,
            borderRadius: t.touch.min / 2,
            backgroundColor: c.scrim,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Icon name="close" size={s.icon.md} color={c.onCamera} />
        </PressableBase>
        <View
          style={{
            flex: 1,
            minHeight: t.touch.min,
            borderRadius: t.radius.pill,
            backgroundColor: c.scrim,
            justifyContent: "center",
            paddingHorizontal: t.space[4],
          }}
        >
          <Text
            nativeID={layoutIntent("trunc")}
            testID="event-pill"
            numberOfLines={1}
            style={{ ...font(t, "sm", "semibold"), color: c.onCamera }}
          >
            {p.eventName}
          </Text>
        </View>
      </View>
      {/* one sentence at a time: the coach mark replaces the hint on first launch; kept out of the aiming area */}
      {p.coach ? (
        <CoachMark text={tr("scan.cap.coach")} />
      ) : p.allowed ? (
        <View
          style={{
            alignSelf: "center",
            backgroundColor: c.scrim,
            borderRadius: t.radius.pill,
            paddingHorizontal: t.space[4],
            paddingVertical: t.space[2],
          }}
        >
          <Text testID="scan-hint" style={{ ...font(t, "sm", "semibold"), color: c.onCamera, textAlign: "center" }}>
            {hint}
          </Text>
          {mode === "batch" ? (
            <Text testID="batch-count" style={{ ...font(t, "md", "bold"), color: c.onCamera, textAlign: "center" }}>
              {p.batchCount === 1 ? tr("scan.cap.batch.count.one") : tr("scan.cap.batch.count", { n: p.batchCount })}
            </Text>
          ) : null}
          {mode === "batch" && p.knownCount > 0 ? (
            <Text testID="batch-known" style={{ ...font(t, "sm", "semibold"), color: c.onCamera, textAlign: "center" }}>
              {p.knownCount === 1 ? tr("scan.cap.batch.known.one") : tr("scan.cap.batch.known", { n: p.knownCount })}
            </Text>
          ) : null}
          {p.fixture ? (
            <Text testID="en1-stats" style={small}>
              {p.fixture.stats}
            </Text>
          ) : null}
          {p.fixture?.perf ? (
            <Text testID="en1-perf" style={small}>
              {p.fixture.perf}
            </Text>
          ) : null}
          {p.fixture?.crop ? (
            <Text testID="en1-crop" style={small}>
              {p.fixture.crop}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/** No camera permission: why it is needed, the way to grant it, and type-in as the way around. */
export function PermissionPanel(p: { canAskAgain: boolean; onAsk: () => void }) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  return (
    <View
      testID="perm-panel"
      style={{
        marginHorizontal: t.space[6],
        gap: t.space[3],
        alignItems: "center",
        backgroundColor: c.scrim,
        borderRadius: t.radius.md,
        padding: t.space[4],
      }}
    >
      <Text style={{ ...font(t, "md", "semibold"), color: c.onCamera, textAlign: "center" }}>
        {tr("scan.cap.perm.why")}
      </Text>
      <PressableBase
        testID="perm-settings"
        accessibilityRole="button"
        onPress={() => (p.canAskAgain ? p.onAsk() : Linking.openSettings())}
        style={{
          minHeight: t.touch.booth,
          paddingHorizontal: t.space[5],
          borderRadius: t.radius.md,
          backgroundColor: c.onCamera,
          justifyContent: "center",
        }}
      >
        <Text style={{ ...font(t, "md", "semibold"), color: c.camera }}>
          {p.canAskAgain ? tr("scan.cap.perm.allow") : tr("scan.cap.perm.settings")}
        </Text>
      </PressableBase>
      <PressableBase
        testID="perm-typein"
        accessibilityRole="button"
        onPress={() => router.push("/lead/new")}
        style={{ minHeight: t.touch.booth, justifyContent: "center" }}
      >
        <Text style={{ ...font(t, "md", "semibold"), color: c.onCamera, textDecorationLine: "underline" }}>
          {tr("scan.cap.typein")}
        </Text>
      </PressableBase>
    </View>
  );
}

export function CaptureDock(p: {
  mode: CaptureMode | null;
  onMode: (m: CaptureMode) => void;
  /** open conversations of this event (the stack button's count) */
  stack: number;
  onStack: () => void;
  allowed: boolean;
  onShutter: () => void;
  /** a new key replays the shutter's pulse ("no card edges found") */
  pulse: number;
  onDone: () => void;
  onLayout: (height: number) => void;
}) {
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const s = sizes(t);
  const { mode } = p;
  const modeChip = (m: CaptureMode, icon: keyof typeof Ionicons.glyphMap, text: string) => (
    <PressableBase
      key={m}
      testID={`mode-${m}`}
      accessibilityRole="radio"
      accessibilityState={{ selected: mode === m }}
      onPress={() => p.onMode(m)}
      style={{
        flex: 1,
        minHeight: t.touch.booth,
        borderRadius: t.radius.pill,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: t.space[1],
        backgroundColor: mode === m ? c.onCamera : "transparent",
      }}
    >
      <Icon
        name={icon}
        size={s.icon.md}
        color={mode === m ? c.camera : c.onCamera}
        alignTo={{ size: t.font.size.md, weight: "semibold" }}
      />
      <Text style={{ ...font(t, "md", "semibold"), color: mode === m ? c.camera : c.onCamera }}>{text}</Text>
    </PressableBase>
  );
  const textButton = (id: string, text: string, onPress: () => void) => (
    <PressableBase
      testID={id}
      accessibilityRole="button"
      onPress={onPress}
      style={{
        minHeight: t.touch.booth,
        paddingHorizontal: t.space[4],
        borderRadius: t.radius.pill,
        backgroundColor: c.scrim,
        justifyContent: "center",
      }}
    >
      <Text style={{ ...font(t, "md", "semibold"), color: c.onCamera }}>{text}</Text>
    </PressableBase>
  );
  // @relation(US-206-AC1, scope=range_start)
  return (
    <View onLayout={(e) => p.onLayout(e.nativeEvent.layout.height)} style={{ padding: t.space[4], gap: t.space[3] }}>
      {/* mode switch in thumb reach, 56 dp; badges and QR codes share one "Code" mode */}
      <View
        accessibilityRole="radiogroup"
        accessibilityLabel={tr("scan.cap.mode.label")}
        style={{ flexDirection: "row", padding: t.space[1], borderRadius: t.radius.pill, backgroundColor: c.scrim }}
      >
        {modeChip("card", "card-outline", tr("scan.mode.card"))}
        {modeChip("code", "qr-code-outline", tr("scan.cap.mode.code"))}
        {modeChip("batch", "albums-outline", tr("scan.cap.mode.batch"))}
      </View>
      {/* three slots: equal flex sides around the fixed shutter, so it sits on the screen centre line (dock.ts) */}
      <View style={{ ...dockRow.row, paddingBottom: t.space[2] }}>
        <View style={dockRow.start}>
          <PressableBase
            testID="stack-button"
            accessibilityRole="button"
            accessibilityLabel={tr("scan.cap.stack.label", { n: p.stack })}
            onPress={p.onStack}
            style={{
              width: t.touch.booth,
              height: t.touch.booth,
              borderRadius: t.radius.sm,
              backgroundColor: c.surface,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Text testID="stack-count" style={{ ...font(t, "md", "bold"), color: c.text }}>
              {p.stack}
            </Text>
          </PressableBase>
        </View>
        <View testID="scan-button-slot" style={dockRow.centre}>
          {mode === "code" ? (
            // in Code mode the shutter is neutral: it only explains
            <PressableBase
              testID="scan-button"
              nativeID={layoutIntent("center-screen", "center")}
              accessibilityRole="button"
              accessibilityLabel={tr("scan.capture")}
              onPress={p.onShutter}
              style={{
                width: t.touch.hero,
                height: t.touch.hero,
                borderRadius: t.touch.hero / 2,
                borderWidth: s.scanRing,
                borderColor: c.onCamera,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Icon name="qr-code-outline" size={s.icon.lg} color={c.onCamera} />
            </PressableBase>
          ) : (
            <ScanButton
              key={`pulse-${p.pulse}`}
              label={tr("scan.capture")}
              disabled={!p.allowed}
              flashKey={0}
              onPress={p.onShutter}
            />
          )}
        </View>
        <View style={dockRow.end}>
          <PressableBase
            testID="scan-done"
            accessibilityRole="button"
            onPress={p.onDone}
            style={{
              maxWidth: "100%",
              minHeight: t.touch.booth,
              paddingHorizontal: t.space[4],
              borderRadius: t.radius.pill,
              borderWidth: t.borderWidth.control,
              borderColor: c.onCamera,
              flexDirection: "row",
              alignItems: "center",
              gap: t.space[1],
            }}
          >
            <Text numberOfLines={1} style={{ ...font(t, "md", "semibold"), color: c.onCamera, flexShrink: 1 }}>
              {tr("scan.done")}
            </Text>
            <Icon
              name="chevron-forward"
              size={s.icon.md}
              color={c.onCamera}
              alignTo={{ size: t.font.size.md, weight: "semibold" }}
            />
          </PressableBase>
        </View>
      </View>
      <View
        style={{ flexDirection: "row", justifyContent: "space-between", gap: t.space[2], paddingBottom: t.space[4] }}
      >
        {textButton("scan-typein", tr("scan.cap.typein"), () => router.push("/lead/new"))}
        {/* a conversation without a scan, from the camera */}
        {textButton("scan-noscan", tr("scan.cap.noscan"), () => router.push("/lead/new?mode=noscan"))}
        {textButton("scan-photos", tr("scan.cap.photos"), () => router.push("/import"))}
      </View>
    </View>
  );
  // @relation(US-206-AC1, scope=range_end)
}
