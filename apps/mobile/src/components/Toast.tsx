// Toast v2 (toast.md v0.2): one at a time, above the dock / shutter, never above the bottom safe area.
// A `surface` card in every context (also on the camera: booth-critical text at 7:1), a status badge
// left, then slots: title, provisional name, sub line, an optional row (the camera's capture toast carries neither
// rating nor type since D24/D27; the `rating`/`type` slots stay for other hosts), a fixed row for
// ConversationHint, and one action (Undo / Open / Try again).
// Timing and queueing come from the pure `toastReducer` (model/toast.ts):
// - capture with Undo stays `motion.duration.undo-window`; a rating/type tap extends by `timing.rating-extend`
//   (RatingSegment/TypeChip call `useToastControl().extend()` themselves);
// - while a slot holds the toast (an open TypeSheet), it never times out and a new toast is queued, so the
//   slots stay bound to their lead; the queued toast shows on release;
// - the same `id` again updates in place and keeps the deadline; with a screen reader on the
//   toast stays until dismissed or replaced (WCAG 2.2.1).
// Use <ToastHost> to lay it over the camera/list on reserved space, so nothing jumps.
import { createContext, useContext, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { layoutIntent } from "./layoutIntent";
import { Icon } from "./Icon";
import { roleColors, sizes, typeRole, useTheme } from "../theme";
import { useI18n } from "../i18n";
import { PressableBase } from "./PressableBase";
import {
  emptyQueue,
  toastLines,
  toastReducer,
  type ToastEntry,
  type ToastEvent,
  type ToastKind,
  type ToastQueueState,
} from "./model/toast";

export type { ToastKind };

export interface ToastModel {
  /** Stable id (e.g. the lead id). Same id = update in place; a new id = a new toast. Defaults to kind + title */
  id?: string;
  kind: ToastKind;
  title: string;
  sub?: string;
  /**
   * name slot: on-device OCR name marked provisional until the server confirms ("Anna Becker? · checking").
   * `label` replaces the provisional wording when the caller knows more (offline: "not checked yet").
   */
  name?: { text: string; provisional?: boolean; label?: string };
  action?: { label: string; onPress: () => void };
}

export interface ToastSlots {
  /** RatingSegment (DS) for this toast's lead */
  rating?: ReactNode;
  /** TypeChip (DS) for this toast's lead */
  type?: ReactNode;
  /** ConversationHint */
  hint?: ReactNode;
}

/** What a slot component can do with the toast it sits in. Outside a toast these are no-ops. */
export interface ToastControl {
  /** keep the toast (and this slot) alive and bound to its lead, e.g. while a sheet is open */
  hold(): void;
  release(): void;
  /** a tap inside the toast: give it `timing.rating-extend` more */
  extend(): void;
}
const noop: ToastControl = { hold() {}, release() {}, extend() {} };
const ToastCtx = createContext<ToastControl>(noop);
export const useToastControl = () => useContext(ToastCtx);

const BADGE: Record<ToastKind, { icon: keyof typeof Ionicons.glyphMap; role: string }> = {
  capture: { icon: "checkmark", role: "accent" },
  success: { icon: "checkmark", role: "status-crm" },
  info: { icon: "information", role: "status-sent" },
  warning: { icon: "alert", role: "status-needs" },
  error: { icon: "close", role: "danger" },
};

type Payload = { model: ToastModel };
type Bound = { slots?: ToastSlots; reserveHint?: boolean; fixed?: boolean };

function useScreenReader(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    let live = true;
    AccessibilityInfo.isScreenReaderEnabled?.()
      .then((v) => live && setOn(v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.("screenReaderChanged", setOn);
    return () => {
      live = false;
      sub?.remove?.();
    };
  }, []);
  return on;
}

export function Toast({
  toast,
  onDone,
  onCamera,
  slots,
  reserveHint,
  extendKey,
  fixed: fixedProp,
}: {
  toast: ToastModel | null;
  onDone: () => void;
  /** on the dark viewfinder: no hairline border */
  onCamera?: boolean;
  /** slots bound to `toast` (rendered for this toast's lead only) */
  slots?: ToastSlots;
  /** keep the hint row (fixed height) while the person lookup is in flight; shows a quiet placeholder */
  reserveHint?: boolean;
  /** legacy: bump to extend; slot components now call useToastControl().extend() themselves */
  extendKey?: number;
  /** a lead's capture toast without a slot row (camera, D27): still one height from the first frame */
  fixed?: boolean;
}) {
  const t = useTheme();
  const { t: tr } = useI18n();
  const c = t.color;
  const sr = useScreenReader();
  const [state, dispatch] = useReducer(
    (s: ToastQueueState<Payload>, ev: ToastEvent<Payload>) => toastReducer(s, ev, t),
    emptyQueue<Payload>(),
  );
  const done = useRef(onDone);
  done.current = onDone;

  // slots are bound to the toast id they were given with: a held toast keeps the slots of its own lead
  const propId = toast ? (toast.id ?? `${toast.kind}:${toast.title}`) : null;
  const bound = useRef(new Map<string, Bound>());
  if (propId) bound.current.set(propId, { slots, reserveHint, fixed: fixedProp });
  // feed toast changes into the queue (same id = update; new id while held = queued)
  useEffect(() => {
    const entry: ToastEntry<Payload> | null =
      toast && propId ? { id: propId, kind: toast.kind, hasUndo: !!toast.action, payload: { model: toast } } : null;
    dispatch({ type: "show", entry, now: Date.now(), screenReader: sr });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast]);
  useEffect(() => {
    if (extendKey) dispatch({ type: "extend", now: Date.now() });
  }, [extendKey]);
  // one timer for the current deadline
  useEffect(() => {
    if (state.deadline === null || state.holds > 0) return;
    const h = setTimeout(
      () => dispatch({ type: "tick", now: Date.now(), screenReader: sr }),
      Math.max(0, state.deadline - Date.now()),
    );
    return () => clearTimeout(h);
  }, [state.deadline, state.holds, sr]);
  // the caller's toast ended (timed out or dismissed with nothing queued)
  const hadCurrent = useRef(false);
  useEffect(() => {
    if (state.current) hadCurrent.current = true;
    else if (hadCurrent.current) {
      hadCurrent.current = false;
      done.current();
    }
  }, [state.current]);

  const control = useMemo<ToastControl>(
    () => ({
      hold: () => dispatch({ type: "hold" }),
      release: () => dispatch({ type: "release", now: Date.now(), screenReader: sr }),
      extend: () => dispatch({ type: "extend", now: Date.now() }),
    }),
    [sr],
  );

  const cur = state.current;
  if (!cur) return null;
  const { model } = cur.payload;
  for (const k of bound.current.keys())
    if (k !== cur.id && k !== state.next?.id && k !== propId) bound.current.delete(k);
  const { slots: sl, reserveHint: reserve, fixed: fixedBound } = bound.current.get(cur.id) ?? {};
  const badge = BADGE[model.kind];
  const badgeColors =
    badge.role === "accent"
      ? { fg: c.onAccent, subtle: c.accent }
      : (({ fg, subtle }) => ({ fg, subtle }))(roleColors(t, badge.role));
  const s = sizes(t);
  const hasRow = !!(sl?.rating || sl?.type);
  // a capture toast keeps one height from the first frame (model/toast.ts toastLines)
  const lines = toastLines(model, { row: hasRow, hint: !!sl?.hint, reserveHint: !!reserve, fixed: !!fixedBound });
  const fixed = model.kind === "capture" && (hasRow || !!fixedBound);
  return (
    <ToastCtx.Provider value={control}>
      <View
        key={cur.id}
        testID={`toast-${model.kind}`}
        accessibilityLiveRegion={model.kind === "error" ? "assertive" : "polite"}
        accessibilityRole={model.kind === "error" ? "alert" : undefined}
        style={{
          borderRadius: t.radius.lg,
          backgroundColor: c.surface,
          padding: t.space[3],
          gap: t.space[3],
          zIndex: t.z.toast,
          borderWidth: onCamera ? 0 : t.borderWidth.hairline,
          borderColor: c.border,
          ...t.elevation[3].native,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: t.space[3], minHeight: t.touch.booth }}>
          <View
            style={{
              width: s.avatarSm,
              height: s.avatarSm,
              borderRadius: s.avatarSm / 2,
              backgroundColor: badgeColors.subtle,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <Icon name={badge.icon} size={s.icon.md} color={badgeColors.fg} />
          </View>
          <View style={{ flex: 1, gap: t.space[1] / 2 }}>
            <Text testID="toast-title" style={{ ...typeRole(t, "body", "semibold"), color: c.text }}>
              {model.title}
            </Text>
            {model.name ? (
              model.name.provisional ? (
                <Text
                  nativeID={layoutIntent("trunc")}
                  testID="toast-name-provisional"
                  numberOfLines={fixed ? 1 : undefined}
                  accessibilityLabel={tr("ds.provisional.a11y", { name: model.name.text })}
                  style={{ ...typeRole(t, "support"), color: c.muted, fontStyle: "italic" }}
                >
                  {model.name.label ?? tr("ds.provisional", { name: model.name.text })}
                </Text>
              ) : (
                <Text
                  nativeID={layoutIntent("trunc")}
                  testID="toast-name"
                  numberOfLines={fixed ? 1 : undefined}
                  style={{ ...typeRole(t, "support", "semibold"), color: c.text }}
                >
                  {model.name.text}
                </Text>
              )
            ) : lines.includes("name") ? (
              <Text
                testID="toast-name-reserved"
                accessibilityElementsHidden
                importantForAccessibility="no"
                style={{ ...typeRole(t, "support") }}
              >
                {" "}
              </Text>
            ) : null}
            {model.sub ? (
              <Text
                nativeID={layoutIntent("trunc")}
                numberOfLines={fixed ? 1 : undefined}
                style={{ ...typeRole(t, "support"), color: c.muted }}
              >
                {model.sub}
              </Text>
            ) : lines.includes("sub") ? (
              <Text accessibilityElementsHidden importantForAccessibility="no" style={{ ...typeRole(t, "support") }}>
                {" "}
              </Text>
            ) : null}
          </View>
          {model.action ? (
            <PressableBase
              testID="toast-action"
              size="booth"
              accessibilityLabel={model.action.label}
              onPress={model.action.onPress}
              style={{ justifyContent: "center", paddingHorizontal: t.space[3] }}
            >
              <Text style={{ ...typeRole(t, "body", "semibold"), color: c.brandText, textDecorationLine: "underline" }}>
                {model.action.label}
              </Text>
            </PressableBase>
          ) : (
            <PressableBase
              testID="toast-dismiss"
              size="booth"
              accessibilityLabel={tr("ds.dismiss")}
              onPress={() => dispatch({ type: "dismiss", now: Date.now(), screenReader: sr })}
              style={{ alignItems: "center", justifyContent: "center" }}
            >
              <Icon name="close" size={s.icon.md} color={c.muted} />
            </PressableBase>
          )}
        </View>
        {hasRow ? (
          <View testID="toast-slot-row" style={{ flexDirection: "row", alignItems: "center", gap: t.touch.gap }}>
            {sl?.rating ? <View style={{ flex: 1 }}>{sl.rating}</View> : null}
            {sl?.type}
          </View>
        ) : null}
        {lines.includes("hint") ? (
          <View testID="toast-slot-hint" style={{ height: s.hintRow, justifyContent: "center", overflow: "hidden" }}>
            {sl?.hint ??
              (reserve ? (
                <View
                  testID="toast-hint-pending"
                  accessibilityElementsHidden
                  style={{
                    height: s.skeletonLine,
                    width: "60%",
                    borderRadius: t.radius.pill,
                    backgroundColor: c.surfaceSunken,
                  }}
                />
              ) : null)}
          </View>
        ) : null}
      </View>
    </ToastCtx.Provider>
  );
}

/** Lays the toast over the screen on reserved space above the dock/shutter, so nothing below it moves (XG-SM-3). */
export function ToastHost({ bottom, children }: { bottom: number; children: ReactNode }) {
  const t = useTheme();
  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: t.rhythm.insetScreen,
        right: t.rhythm.insetScreen,
        bottom,
        zIndex: t.z.toast,
      }}
    >
      {children}
    </View>
  );
}
