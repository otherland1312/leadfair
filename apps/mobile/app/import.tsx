// @relation(US-212, scope=file)
// Import card photos (D15): from the share sheet (one explicit confirmation) or the system picker
// (choosing the photos is the confirmation). Each image goes through the same native crop + OCR as a
// camera capture and becomes a lead of the active event; the server extraction follows when online.
// Security: this screen never takes URIs from route params or deep links. The native module
// copied the shared or picked photos into private staging while the grant was valid and hands over only
// those copies; type, size and dimensions are checked natively, EXIF is applied and stripped.
import { useCallback, useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import { useCore } from "../src/session";
import { useEvent } from "../src/hooks";
import { useI18n } from "../src/i18n";
import { PressableBase } from "../src/components/PressableBase";
import { haptic } from "../src/haptics";
import { font, useTheme } from "../src/theme";
import { CardCapture } from "../modules/card-capture";
import { useCaptureFlow } from "../modules/capture-ui/useCaptureFlow";
import { ins } from "../modules/capture-ui/ins";
import { setImportedCount } from "../modules/capture-ui/pending";

const EN1 = process.env.EXPO_PUBLIC_EN1 === "1";

type Phase = "waiting" | "confirm" | "working" | "done";

export default function Import() {
  const { eventId, label } = useCore();
  const { event } = useEvent(eventId);
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const flow = useCaptureFlow();
  const params = useLocalSearchParams<{ fx?: string }>();
  const [refs, setRefs] = useState<string[]>([]);
  const [unreadable, setUnreadable] = useState(0);
  const [phase, setPhase] = useState<Phase>("waiting");
  const [progress, setProgress] = useState({ i: 0, added: 0, skipped: 0 });
  const started = useRef(false);

  const run = useCallback(
    async (list: string[], failedBefore: number) => {
      if (!flow || !eventId) return;
      setPhase("working");
      let added = 0;
      let skipped = 0;
      let unread = failedBefore;
      for (let i = 0; i < list.length; i++) {
        setProgress({ i: i + 1, added, skipped });
        try {
          const img = await CardCapture.processImage(list[i]!);
          const leadId = await flow.cardCaptured({
            eventId,
            capturedBy: label || "booth",
            uri: img.uri,
            cropped: img.cropped,
          });
          if (img.ocr) await flow.ocrArrived(leadId, img.ocr.lines.length ? img.ocr.lines : img.ocr.text);
          ins("import.stored", { lead: leadId, bytes: img.bytes, cropped: img.cropped });
          added++;
        } catch (e) {
          const reason = (e as Error).message ?? "";
          ins("import.rejected", { reason: /unreadable|undecodable/.test(reason) ? "unreadable" : "not_an_image" });
          if (/unreadable|undecodable/.test(reason)) unread++;
          else skipped++;
        }
      }
      void flow.step().catch(() => {});
      haptic(added ? "success" : "error");
      setUnreadable(unread);
      setProgress({ i: list.length, added, skipped });
      setPhase("done");
      // back where the user started, the camera, with the result as a toast
      if (added && !unread && !skipped)
        setTimeout(() => {
          setImportedCount(added);
          if (router.canGoBack()) router.back();
          else router.replace("/scan");
        }, 900);
    },
    [flow, eventId, label],
  );

  const pick = useCallback(async () => {
    try {
      const picked = await CardCapture.pickImages();
      if (picked.length)
        await run(picked, 0); // picking the photos is the confirmation
      else setPhase("confirm");
    } catch {
      setPhase("confirm");
    }
  }, [run]);

  // shared photos (staged natively); a share still being copied arrives as an onShare event
  const collect = useCallback(() => {
    const s = CardCapture.takeSharedImages();
    if (s.uris.length || s.failed.length) {
      setRefs((r) => [...r, ...s.uris]);
      setUnreadable((n) => n + s.failed.filter((f) => f === "unreadable").length);
    }
    return s;
  }, []);

  useEffect(() => {
    if (started.current || !flow) return;
    started.current = true;
    if (EN1 && params.fx) {
      setRefs(CardCapture.en1ImportRefs(String(params.fx).split(",")));
      setPhase("confirm");
      return;
    }
    const s = collect();
    if (s.uris.length || s.failed.length || s.staging) setPhase("confirm");
    else void pick();
  }, [flow, params.fx, collect, pick]);

  useEffect(() => {
    const sub = CardCapture.addListener("onShare", () => {
      collect();
      setPhase((p) => (p === "waiting" ? "confirm" : p));
    });
    return () => sub.remove();
  }, [collect]);

  const n = refs.length;
  const name = event?.name ?? "";
  const cancel = () => (router.canGoBack() ? router.back() : router.replace("/scan"));
  return (
    <SafeAreaView
      style={{ flex: 1, backgroundColor: c.bg, padding: t.space[4], justifyContent: "flex-end", gap: t.space[4] }}
    >
      <Text accessibilityRole="header" style={{ ...font(t, "lg", "bold"), color: c.text }}>
        {tr("scan.import.title")}
      </Text>
      {!eventId ? <Text style={{ ...font(t, "md"), color: c.text }}>{tr("scan.import.noevent")}</Text> : null}
      {phase === "confirm" || phase === "waiting" ? (
        <>
          <Text testID="import-question" style={{ ...font(t, "md"), color: c.text }}>
            {n === 0
              ? tr("scan.import.none")
              : n === 1
                ? tr("scan.import.confirm.one", { event: name })
                : tr("scan.import.confirm", { n, event: name })}
          </Text>
          {unreadable ? (
            <Text testID="import-unreadable" style={{ ...font(t, "sm"), color: c.muted }}>
              {unreadable === 1 ? tr("scan.import.unreadable.one") : tr("scan.import.unreadable", { n: unreadable })}
            </Text>
          ) : null}
          {n > 0 ? (
            <PressableBase
              testID="import-go"
              accessibilityRole="button"
              onPress={() => void run(refs, unreadable)}
              style={{
                minHeight: t.touch.booth,
                borderRadius: t.radius.md,
                backgroundColor: c.brand,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ ...font(t, "md", "semibold"), color: c.onBrand }}>{tr("scan.import.go")}</Text>
            </PressableBase>
          ) : (
            <PressableBase
              testID="import-pick"
              accessibilityRole="button"
              onPress={() => void pick()}
              style={{
                minHeight: t.touch.booth,
                borderRadius: t.radius.md,
                backgroundColor: c.brand,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ ...font(t, "md", "semibold"), color: c.onBrand }}>{tr("scan.import.pick")}</Text>
            </PressableBase>
          )}
          <PressableBase
            testID="import-cancel"
            accessibilityRole="button"
            onPress={cancel}
            style={{ minHeight: t.touch.booth, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ ...font(t, "md", "semibold"), color: c.text }}>{tr("scan.import.cancel")}</Text>
          </PressableBase>
        </>
      ) : phase === "working" ? (
        <Text testID="import-progress" accessibilityLiveRegion="polite" style={{ ...font(t, "md"), color: c.text }}>
          {tr("scan.import.progress", { i: progress.i, n: Math.max(n, progress.i) })}
        </Text>
      ) : (
        <View
          testID="import-done"
          accessibilityLiveRegion="polite"
          style={{ gap: t.space[2], paddingBottom: t.space[4] }}
        >
          <Text style={{ ...font(t, "md", "semibold"), color: c.text }}>
            {progress.added === 1 ? tr("scan.import.done.one") : tr("scan.import.done", { n: progress.added })}
          </Text>
          {unreadable ? (
            <Text style={{ ...font(t, "sm"), color: c.muted }}>
              {unreadable === 1 ? tr("scan.import.unreadable.one") : tr("scan.import.unreadable", { n: unreadable })}
            </Text>
          ) : null}
          {progress.skipped ? (
            <Text style={{ ...font(t, "sm"), color: c.muted }}>
              {tr("scan.import.skipped", { n: progress.skipped })}
            </Text>
          ) : null}
          <PressableBase
            testID="import-back"
            accessibilityRole="button"
            onPress={() => (router.canGoBack() ? router.back() : router.replace("/scan"))}
            style={{ minHeight: t.touch.booth, alignItems: "center", justifyContent: "center" }}
          >
            <Text style={{ ...font(t, "md", "semibold"), color: c.text }}>{tr("scan.done")}</Text>
          </PressableBase>
        </View>
      )}
    </SafeAreaView>
  );
}
