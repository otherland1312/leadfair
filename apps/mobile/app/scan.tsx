// @relation(US-201, US-202, US-203, US-203b, US-204, US-212, US-214, US-133, scope=file)
// Capture camera (flow a; desk
// mode). The native view (modules/card-capture) finds the card's edges, checks that the
// quad carries printed text, captures by itself when the card holds still and sharp, straightens it,
// stores it encrypted and reads its text on the phone; codes are read in Code mode, and in Card mode a
// badge's code wins over the card path. Every capture is a stored lead at once (offline); the toast
// shows the on-device name marked provisional, then the server's fields.
// The fixture build's frame source and status lines are in capture-ui/useFixtureSource.ts, the capture stack in
// capture-ui/useCaptureStack.ts, the controls over the camera in capture-ui/CameraControls.tsx.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { BackHandler, Text, View } from "react-native";
import { requestUnfinished } from "../src/reminders/hooks";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { CameraView, useCameraPermissions } from "expo-camera";
import { Paths } from "expo-file-system";
import { useQuery } from "@powersync/react-native";
import {
  QuickScan,
  badgeLabel,
  cameraBack,
  kvSet,
  startMode,
  type CaptureMode,
  type ScanOutcome,
} from "@leadfair/capture-core";
import { useCore } from "../src/session";
import { useEvent } from "../src/hooks";
import { useI18n } from "../src/i18n";
import { PressableBase } from "../src/components/PressableBase";
import { haptic } from "../src/haptics";
import { font, useTheme } from "../src/theme";
import {
  CardCapture,
  CardCameraView,
  type CardCameraHandle,
  type CaptureEvent,
  type OcrPayload,
} from "../modules/card-capture";
import { Toast, ToastHost, type ToastModel } from "../src/components/Toast";
import { useScanConversations } from "../src/conversation/useScanConversations";
import { StackSheet } from "../modules/capture-ui/StackSheet";
import { useCoachMark } from "../modules/capture-ui/CoachMark";
import { CameraTopBar, CaptureDock, PermissionPanel } from "../modules/capture-ui/CameraControls";
import { useCaptureStack } from "../modules/capture-ui/useCaptureStack";
import { useFixtureSource, type FixtureParams } from "../modules/capture-ui/useFixtureSource";
import { useCaptureFlow, isOnline } from "../modules/capture-ui/useCaptureFlow";
import { timing } from "../modules/capture-ui/timing";
import { useReducedMotion } from "../src/components/useReducedMotion";
import { useCaptureSound } from "../src/captureSettings";
import { ins } from "../modules/capture-ui/ins";
import { takeImportedCount } from "../modules/capture-ui/pending";

const LOW_STORAGE_BYTES = 50 * 1024 * 1024;

// @relation(US-219-AC3, US-218-AC1, scope=range_start)
/**
 * The capture toast (src/components/Toast.tsx) is laid over the camera by ToastHost on reserved space above the
 * dock. `id` = the lead id for a capture, so the confirmed name updates the toast in place and keeps its deadline;
 * `lead` binds the hint slot to that lead (a held toast keeps its own lead's slots). No rating and no contact type
 * on the toast: name, Undo and the colleague label only; both are set at the end of the
 * conversation (the type also from the lead), the rating also in the list.
 */
type ScanToast = ToastModel & { id: string; lead?: string };
// @relation(US-219-AC3, US-218-AC1, scope=range_end)

export default function Scan() {
  const { repo, eventId, label, device } = useCore();
  const { event, questionnaire } = useEvent(eventId);
  const { t: tr } = useI18n();
  const t = useTheme();
  const c = t.color;
  const params = useLocalSearchParams<FixtureParams>();
  const [perm, requestPerm] = useCameraPermissions();
  const [mode, setModeState] = useState<CaptureMode | null>(null);
  const [toast, setToast] = useState<ScanToast | null>(null);
  const insets = useSafeAreaInsets();
  const [dockH, setDockH] = useState(0);
  const [active, setActive] = useState(true);
  const [idle, setIdle] = useState(false);
  const [pulse, setPulse] = useState(0);
  const [batchCount, setBatchCount] = useState(0);
  const [stored, setStored] = useState(0);
  const [handled, setHandled] = useState(0); // stored + recognised duplicates (the fixture run checks none is dropped)
  const fixture = useFixtureSource(params, { stored, handled });
  const camera = useRef<CardCameraHandle>(null);
  const flow = useCaptureFlow();
  const qs = useMemo(
    () => new QuickScan(repo, { eventId: eventId!, capturedBy: label || "booth" }),
    [repo, eventId, label],
  );
  const byImage = useRef(new Map<string, string>()); // native image id -> lead id
  const deskIds = useRef(new Set<string>()); // captures made in desk mode (no return-visit picker)
  const knownRef = useRef<ReadonlySet<string>>(new Set()); // desk captures matched to my earlier conversation
  const earlyOcr = useRef(new Map<string, OcrPayload & { id: string }>()); // OCR that arrived before the lead existed
  const lastNotCard = useRef(0);
  const reducedMotion = useReducedMotion();
  const [captureSound] = useCaptureSound();
  // calm guidance: one sentence; "hold still" only after a card has been seen for a while without locking
  const [holdHint, setHoldHint] = useState(false);
  const quadSince = useRef<{ state: string; at: number }>({ state: "none", at: 0 });
  const stack =
    useQuery<{ n: number }>(
      "SELECT count(*) AS n FROM leads WHERE event_id = ? AND deleted_at IS NULL AND completed_at IS NULL",
      [eventId ?? ""],
    ).data[0]?.n ?? 0;
  const allowed = perm?.granted === true || fixture.feeding;
  const coach = useCoachMark(allowed && mode !== null);

  // first launch: ask for the camera at once (one system dialog, no extra in-app tap)
  useEffect(() => {
    if (perm && !perm.granted && perm.canAskAgain && !fixture.feeding) void requestPerm();
  }, [perm?.granted, perm?.canAskAgain]); // eslint-disable-line react-hooks/exhaustive-deps

  // back from an import: "3 leads added" on the camera
  useFocusEffect(
    useCallback(() => {
      const n = takeImportedCount();
      if (n > 0)
        setToast({
          kind: "info",
          id: `added-${n}-${Date.now()}`,
          title: n === 1 ? tr("scan.import.added.toast.one") : tr("scan.import.added.toast", { n }),
        });
    }, [tr]),
  );

  // @relation(US-201, US-116, scope=range_start)
  // last used mode for this event (the camera reopens in it), else the event's camera default;
  // a fixture run may force one
  useEffect(() => {
    if (fixture.forcedMode) return setModeState(fixture.forcedMode);
    void startMode(device.db, eventId).then((m) => setModeState((cur) => cur ?? m));
  }, [device.db, fixture.forcedMode, eventId]);
  // @relation(US-201, US-116, scope=range_end)
  const resume = useCallback(() => {
    setIdle(false);
    setActive(true);
  }, []);
  const setMode = useCallback(
    (m: CaptureMode) => {
      haptic("select");
      resume();
      setModeState(m);
      setToast(null);
      void kvSet(device.db, "capture.mode", m);
      if (eventId) void kvSet(device.db, `capture.mode.event:${eventId}`, m);
    },
    [device.db, resume, eventId],
  );

  // toast lifetime: undo window for captures, rating taps extend, sheets hold, warnings and errors stay until
  // replaced or dismissed; with a screen reader until dismissed

  const ageText = useCallback(
    (ms: number) => (ms < 5_000 ? tr("scan.cap.age.now") : tr("scan.cap.age.s", { s: Math.round(ms / 1000) })),
    [tr],
  );

  const onLate = useCallback(
    (leadId: string) => setToast({ kind: "warning", id: `late-${leadId}`, title: tr("scan.cap.stack.empty") }),
    [tr],
  );
  const onUndone = useCallback(
    (leadId: string, name: string | undefined) =>
      setToast({
        kind: "info",
        id: `undo-${leadId}`,
        title: tr("scan.cap.undone", { name: name ?? tr("scan.cap.captured.plain") }),
      }),
    [tr],
  );
  const stackState = useCaptureStack({ repo, flow, qs, known: knownRef, onLate, onUndone });
  const { undo, thumbs, doUndo, doRestore, refresh: refreshStack } = stackState;

  const showCapture = useCallback(
    (leadId: string, title: string, extra: Partial<ScanToast> = {}) => {
      setToast({
        kind: "capture",
        id: leadId,
        lead: leadId,
        title,
        action: { label: tr("scan.cap.undo"), onPress: () => void doUndo(leadId, "toast") },
        ...extra,
      });
    },
    [doUndo, tr],
  );

  // @relation(US-208, US-209, scope=range_start)
  // Colleague hint in the toast's hint slot, return-visit picker, never blocking
  const conv = useScanConversations({
    repo,
    eventId,
    label,
    questionnaire,
    discard: async (leadId) => {
      undo.remove(leadId);
      await (flow ? flow.undo(leadId, { restorable: false }) : qs.undo(leadId));
    },
    onCreated: (leadId, o) => {
      // the same bookkeeping as any stored capture: haptic, counter, timing event
      haptic("capture");
      ins("capture.stored", { key: `rescan-${leadId}`, lead: leadId });
      setStored((n) => n + 1);
      undo.push(leadId, o.name ?? tr("scan.cap.badgeid"), o.company ?? "");
      showCapture(leadId, o.name ? tr("scan.cap.captured", { name: o.name }) : tr("scan.cap.badgeid"), {
        sub: o.company ?? undefined,
      });
    },
    provisionalEmail: async (leadId) => (flow ? ((await flow.provisionalFields(leadId)).email ?? null) : null),
    desk: (leadId) => deskIds.current.has(leadId),
  });
  // @relation(US-208, US-209, scope=range_end)
  const convRef = useRef(conv);
  convRef.current = conv;
  knownRef.current = conv.known;
  const knownCount = conv.known.size;

  // the on-device name goes into the DS name slot, marked provisional; offline it says "not checked yet"
  const provisionalName = useCallback(
    (name: string) => ({
      text: name,
      provisional: true,
      ...(isOnline() ? {} : { label: tr("scan.cap.provisional.offline", { name }) }),
    }),
    [tr],
  );

  // ---------- codes ----------
  const onOutcome = useCallback(
    (o: ScanOutcome, key: string, fromCard: boolean, payload?: string) => {
      if (o.kind === "unreadable") {
        haptic(o.haptic);
        setToast({
          kind: "error",
          id: `u-${key}`,
          title: tr("scan.unreadable"),
          ...(o.offerManual
            ? { action: { label: tr("scan.cap.typein"), onPress: () => router.push("/lead/new") } }
            : {}),
        });
        return;
      }
      if (o.kind === "duplicate") {
        setHandled((n) => n + 1);
        const time = new Date(o.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        if (payload !== undefined) {
          // a known person is never merged: a new conversation at once, then picker / hint
          void convRef.current
            .duplicate(o, payload)
            .then((r) => {
              if (r === "same")
                setToast({
                  kind: "info",
                  id: `d-${key}`,
                  title: tr("scan.cap.dup.mine", { time }),
                  ...(undo.canUndo(o.leadId)
                    ? { action: { label: tr("scan.cap.undo"), onPress: () => void doUndo(o.leadId, "toast") } }
                    : {}),
                });
            })
            .catch((err: Error) => {
              // never a silent loss
              haptic("error");
              setToast({ kind: "error", id: `d-${key}`, title: tr("lead.savefailed", { reason: err.message }) });
            });
          return;
        }
        if (o.by === (label || "booth")) {
          // own lead again: a calm label, Undo kept while the capture is still undoable
          setToast({
            kind: "info",
            id: `d-${key}`,
            title: tr("scan.cap.dup.mine", { time }),
            ...(undo.canUndo(o.leadId)
              ? { action: { label: tr("scan.cap.undo"), onPress: () => void doUndo(o.leadId, "toast") } }
              : {}),
          });
        } else {
          haptic(o.haptic);
          setToast({
            kind: "warning",
            id: `d-${key}`,
            title: tr("scan.cap.dup.other", { time, user: o.by }),
            action: { label: tr("scan.dup.open"), onPress: () => router.push(`/lead/${o.leadId}`) },
          });
        }
        return;
      }
      haptic(o.haptic);
      ins("capture.stored", { key, lead: o.leadId });
      setStored((n) => n + 1);
      setHandled((n) => n + 1);
      if (o.kind === "captured" && o.name) {
        undo.push(o.leadId, o.name, o.company ?? "");
        showCapture(o.leadId, tr("scan.cap.captured", { name: o.name }), {
          sub: (fromCard ? tr("scan.cap.fromcard") : o.company) ?? undefined,
        });
      } else {
        void repo
          .get(o.leadId)
          .then((r) =>
            undo.relabel(o.leadId, tr("scan.cap.badge", { digits: badgeLabel(r?.raw_qr) }), tr("scan.cap.badgeid")),
          );
        undo.push(o.leadId, tr("scan.cap.badgeid"));
        showCapture(o.leadId, tr("scan.cap.badgeid"));
      }
      ins("toast.shown", { key });
      convRef.current.captured(o.leadId);
    },
    [showCapture, tr, tr, undo, label, doUndo, repo],
  );

  const onCode = useCallback(
    (e: { nativeEvent: { payload: string; t: number; fromCard: boolean } }) => {
      if (!mode) return;
      const fromCard = e.nativeEvent.fromCard;
      if (!fromCard && mode !== "code") return;
      const key = `code-${e.nativeEvent.t}-${e.nativeEvent.payload.length}`;
      ins("capture.shutter", { key, path: "code" }, e.nativeEvent.t);
      // the person lookup starts now, before the lead is stored (the label shows within 1.5 s)
      convRef.current.prefetch(e.nativeEvent.payload, "badge");
      // @relation(US-201-AC5, scope=range_start)
      // every code is handled (no busy gate), so a queue of badges at 3/s loses none
      void qs
        .code(e.nativeEvent.payload, "badge")
        .then((o) => o && onOutcome(o, key, fromCard, e.nativeEvent.payload))
        .catch((err: Error) => {
          haptic("error");
          setToast({ kind: "error", id: key, title: tr("lead.savefailed", { reason: err.message }) });
        });
      // @relation(US-201-AC5, scope=range_end)
    },
    [mode, qs, onOutcome, tr],
  );

  // ---------- card ----------
  const onShutterEv = useCallback((e: { nativeEvent: { t: number } }) => {
    haptic("capture");
    ins("capture.shutter", { key: `img-${e.nativeEvent.t}`, path: "card" }, e.nativeEvent.t);
  }, []);

  // "Adjust crop": the system document scanner, only after the in-camera crop found no edges
  const adjustCrop = useCallback(
    async (leadId: string) => {
      try {
        const r = await CameraView.scanDocumentAsync({ pageLimit: 1 } as never);
        const page = r?.pages?.[0];
        if (!page || !flow) return;
        const img = await CardCapture.processImage(page);
        await flow.replaceImage(leadId, img.uri, img.cropped);
        if (img.ocr) await flow.ocrArrived(leadId, img.ocr.lines.length ? img.ocr.lines : img.ocr.text);
        setToast(null);
      } catch {
        setToast({ kind: "error", id: `adj-${leadId}`, title: tr("scan.cap.failed") });
      }
    },
    [flow, tr],
  );

  const handleOcr = useCallback(
    async (leadId: string, ev: OcrPayload & { id: string }) => {
      if (!flow) return;
      const r = await flow.ocrArrived(leadId, ev.lines.length ? ev.lines : ev.text);
      ins("ocr.done", { key: leadId, ms: ev.ms, hasName: r.name ? 1 : 0, rotation: ev.rotation ?? 0 });
      if (r.duplicateOf) {
        // the same card again within 10 s (a re-trigger): this capture is undone, the first one stays
        undo.remove(leadId);
        setToast((cur) =>
          cur?.id === leadId
            ? {
                kind: "info",
                id: `dup-${leadId}`,
                title: tr("scan.cap.dup.mine", {
                  time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
                }),
              }
            : cur,
        );
        return;
      }
      if (r.name) undo.relabel(leadId, r.name, r.company ?? "");
      // @relation(US-209-AC2, scope=range_start)
      convRef.current.captured(leadId); // the on-device e-mail may name a known person
      // @relation(US-209-AC2, scope=range_end)
      setToast((cur) => {
        if (!cur || cur.id !== leadId) return cur;
        if (!r.name) return cur;
        return r.provisional
          ? { ...cur, title: tr("scan.cap.captured.plain"), name: provisionalName(r.name), sub: r.company ?? undefined }
          : { ...cur, title: tr("scan.cap.captured", { name: r.name }), name: undefined, sub: r.company ?? undefined };
      });
      // OCR text goes ahead of the image; the server's fields replace the provisional ones
      await flow.step().catch(() => {});
      let d = await flow.display(leadId);
      // the lead may be on its way back from the sync for a moment after its upload: the server's fields follow then
      // (capture-core LEAD_GRACE_MS); the toast takes them while it is still up
      for (let i = 0; i < 8 && d.provisional && isOnline(); i++) {
        await new Promise((r) => setTimeout(r, 1_000));
        d = await flow.display(leadId);
      }
      if (!d.provisional && d.name) {
        ins("server.fields", { key: leadId });
        undo.relabel(leadId, d.name, d.company ?? "");
        setToast((cur) =>
          cur && cur.id === leadId
            ? {
                ...cur,
                title: tr("scan.cap.captured", { name: d.name! }),
                name: undefined,
                sub: d.company ?? undefined,
              }
            : cur,
        );
      }
    },
    [flow, undo, tr, provisionalName],
  );

  const onCaptured = useCallback(
    async (e: { nativeEvent: CaptureEvent }) => {
      const ev = e.nativeEvent;
      if (!flow || !eventId) return;
      const key = `img-${ev.shutterT}`;
      try {
        if (Paths.availableDiskSpace < LOW_STORAGE_BYTES)
          setToast({ kind: "warning", id: "storage", title: tr("scan.cap.storage") });
        const leadId = await flow.cardCaptured({
          eventId,
          capturedBy: label || "booth",
          uri: ev.uri,
          cropped: ev.cropped,
        });
        byImage.current.set(ev.id, leadId);
        setStored((n) => n + 1);
        ins("capture.stored", {
          key,
          lead: leadId,
          bytes: ev.bytes,
          w: ev.width,
          h: ev.height,
          cropped: ev.cropped,
          convertMs: ev.convertMs,
          warpMs: ev.warpMs,
          encodeMs: ev.encodeMs,
          auto: ev.auto,
          rotation: ev.rotation,
          seenToStoredMs: ev.t - ev.firstSeenT,
        });
        undo.push(leadId, tr("scan.cap.captured.plain"));
        void CardCapture.thumbnail(ev.uri).then((th) => {
          thumbs.current.set(leadId, th); // shown in the stack sheet (the toast has no image slot)
        });
        fixture.checkCrop(ev);
        if (mode === "batch") {
          deskIds.current.add(leadId);
          setBatchCount((n) => n + 1);
        } else if (ev.cropped) showCapture(leadId, tr("scan.cap.captured.plain"));
        else
          showCapture(leadId, tr("scan.cap.captured.plain"), {
            sub: tr("scan.cap.uncropped"),
            action: { label: tr("scan.cap.adjust"), onPress: () => void adjustCrop(leadId) },
          });
        ins("toast.shown", { key });
        const early = earlyOcr.current.get(ev.id);
        if (early) {
          earlyOcr.current.delete(ev.id);
          byImage.current.delete(ev.id);
          void handleOcr(leadId, early);
        }
      } catch {
        haptic("error");
        setToast({ kind: "error", id: ev.id, title: tr("scan.cap.failed") });
      }
    },
    [flow, eventId, label, mode, fixture.checkCrop, showCapture, adjustCrop, tr, undo, thumbs, handleOcr],
  );

  const onOcr = useCallback(
    (e: { nativeEvent: OcrPayload & { id: string } }) => {
      const leadId = byImage.current.get(e.nativeEvent.id);
      if (!leadId) {
        earlyOcr.current.set(e.nativeEvent.id, e.nativeEvent); // the lead is still being stored
        return;
      }
      byImage.current.delete(e.nativeEvent.id);
      void handleOcr(leadId, e.nativeEvent);
    },
    [handleOcr],
  );

  const onQuad = useCallback(
    (e: { nativeEvent: { state: string; fps?: number; analysisMs?: number } }) => {
      const st = e.nativeEvent.state;
      const now = Date.now();
      if (st !== quadSince.current.state) quadSince.current = { state: st, at: now };
      // debounced both ways: the sentence changes at most once per situation, never with every frame
      if (st === "seen" && now - quadSince.current.at >= 1_500) setHoldHint(true);
      else if (st === "ready" || (st === "none" && now - quadSince.current.at >= 1_000)) setHoldHint(false);
      fixture.onAnalysis(e.nativeEvent.fps, e.nativeEvent.analysisMs);
      if (st !== "not_card" || now - lastNotCard.current < 8_000) return;
      lastNotCard.current = Date.now();
      // replaces another hint (e.g. "No card edges found" from a camera that started slowly, still up for its 4 s):
      // the gate decides once per held object, so a dropped hint never comes back
      setToast((cur) =>
        cur && cur.kind !== "info" ? cur : { kind: "info", id: `nc-${Date.now()}`, title: tr("scan.cap.notcard") },
      );
    },
    [tr, fixture.onAnalysis],
  );

  const onNoEdges = useCallback(() => {
    setPulse((p) => p + 1);
    setToast({ kind: "info", id: `noedges-${Date.now()}`, title: tr("scan.cap.noedges") });
  }, [tr]);

  const onIdle = useCallback(() => {
    setIdle(true);
    setActive(false);
  }, []);

  const onReady = useCallback((e: { nativeEvent: { t: number; startMs: number } }) => {
    ins("camera.ready", { startMs: e.nativeEvent.startMs }, e.nativeEvent.t);
  }, []);

  // native frame-source and capture errors (fixture files, camera binding): only logged, the screen stays usable
  const onCameraError = useCallback(
    (e: { nativeEvent: { code: string } }) => ins("camera.error", { code: e.nativeEvent.code }),
    [],
  );

  const shutter = useCallback(() => {
    if (!allowed) return void requestPerm();
    resume();
    if (mode === "code") {
      // @relation(US-201-AC6, scope=range_start)
      // never a success style for the code shutter
      setToast({ kind: "info", id: `bs-${Date.now()}`, title: tr("scan.cap.hint.code") });
      // @relation(US-201-AC6, scope=range_end)
      return;
    }
    void camera.current?.shutter();
  }, [allowed, mode, requestPerm, tr, resume]);

  // the close button and the system back (gesture / button) share one rule: back to the previous screen, or to
  // the lead list when the camera is the first screen (cold start) — never out of the app. An open sheet (a
  // Modal) takes the back event itself first.
  const close = useCallback(() => {
    const to = cameraBack(router.canGoBack());
    if (to.kind === "back") router.back();
    else router.replace(to.to);
  }, []);
  useFocusEffect(
    useCallback(() => {
      const sub = BackHandler.addEventListener("hardwareBackPress", () => {
        close();
        return true;
      });
      return () => sub.remove();
    }, [close]),
  );
  // @relation(US-211-AC1, scope=range_start)
  // "Done" opens the list with today's unfinished conversations docked above
  // the tab bar (the list ignores it when nothing is unfinished)
  const done = () => {
    requestUnfinished("docked");
    router.navigate("/(tabs)");
  };
  // @relation(US-211-AC1, scope=range_end)
  const openStack = () => {
    resume();
    refreshStack();
    stackState.setOpen(true);
  };

  return (
    <View style={{ flex: 1, backgroundColor: c.camera }}>
      {allowed && mode ? (
        <CardCameraView
          ref={camera}
          testID="card-camera"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
          mode={mode}
          active={active}
          autoCapture={!stackState.open}
          idleMs={timing["camera-idle-pause"]}
          frameSource={fixture.frameSource}
          quadColor={c.onCamera}
          quadReadyColor={c.accent}
          reducedMotion={reducedMotion}
          settleMs={t.motion.duration.base}
          fadeMs={t.motion.duration.fast}
          holdMs={timing["autocapture-hold"]}
          captureSound={captureSound}
          onReady={onReady}
          onQuad={onQuad}
          onCode={onCode}
          onShutter={onShutterEv}
          onCaptured={(e) => void onCaptured(e)}
          onOcr={onOcr}
          onNoEdges={onNoEdges}
          onIdle={onIdle}
          onError={onCameraError}
        />
      ) : null}
      <SafeAreaView style={{ flex: 1, justifyContent: "space-between" }}>
        <CameraTopBar
          eventName={event?.name ?? ""}
          onClose={close}
          coach={coach}
          allowed={allowed}
          mode={mode}
          holdHint={holdHint}
          batchCount={batchCount}
          knownCount={knownCount}
          fixture={fixture.lines}
        />
        {!allowed ? <PermissionPanel canAskAgain={!!perm?.canAskAgain} onAsk={() => void requestPerm()} /> : null}
        <CaptureDock
          mode={mode}
          onMode={setMode}
          stack={stack}
          onStack={openStack}
          allowed={allowed}
          onShutter={shutter}
          pulse={pulse}
          onDone={done}
          onLayout={setDockH}
        />
      </SafeAreaView>

      {idle ? (
        // covers the camera area only: the bottom controls stay usable and resume on their own
        <PressableBase
          testID="idle-resume"
          accessibilityRole="button"
          pressed="none"
          size="none"
          onPress={resume}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: t.touch.hero * 4,
            backgroundColor: c.scrim,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ ...font(t, "lg", "semibold"), color: c.onCamera }}>{tr("scan.cap.idle")}</Text>
        </PressableBase>
      ) : null}

      {/* the toast over the camera on reserved space above the dock: nothing below it moves (XG-SM-3) */}
      <ToastHost bottom={insets.bottom + dockH}>
        <Toast
          toast={toast}
          onDone={() => setToast(null)}
          onCamera
          slots={toast?.lead && toast.kind === "capture" ? { hint: conv.slotsFor(toast.lead).hint } : undefined}
          reserveHint={toast?.kind === "capture" && conv.slotsFor(toast.lead).reserveHint}
          fixed={toast?.kind === "capture" && !!toast.lead}
        />
      </ToastHost>

      {conv.sheet}

      <StackSheet
        open={stackState.open}
        rows={stackState.rows}
        text={{
          known: tr("known.badge"),
          title: tr("scan.cap.stack.title"),
          empty: tr("scan.cap.stack.empty"),
          undo: tr("scan.cap.undo"),
          restore: tr("scan.cap.restore"),
          removed: (name) => tr("scan.cap.removed", { name }),
          age: ageText,
        }}
        onUndo={(id) => void doUndo(id, "stack")}
        onRestore={(id) => void doRestore(id)}
        onClose={() => stackState.setOpen(false)}
      />
    </View>
  );
}
