// Design tokens in React Native (D9): every colour, size, radius and duration comes from
// @leadfair/design-tokens. Component sizes the specs name (pill 28, avatar 44, row 72, icons) are
// derived from the token scales here, in one place, so a token change restyles the whole app.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { View, useColorScheme } from "react-native";
import * as SecureStore from "expo-secure-store";
import { theme as themeOf, lineHeight, type Theme, type ThemeMode } from "@leadfair/design-tokens";
import { isDarkMode, loadPreference, resolveMode, savePreference, type ThemePreference } from "./theme-prefs";
import { registerFonts } from "./fonts";

export type { Theme, ThemeMode, ThemePreference };
export { SYSTEM_PAIR, THEME_PREFERENCES, isDarkMode, swatch } from "./theme-prefs";

/** Sizes named by the component specs, expressed in token units. */
export function sizes(t: Theme) {
  return {
    icon: { sm: t.icon.xs, md: t.icon.md, lg: t.icon.lg }, // 14, 20, 28 (tokens icon.*)
    pillHeight: t.space[8], // 32 (status-pill.md v0.2: font.size.pill at arm's length)
    avatar: t.space[10] + t.space[1], // 44 (lead-list-item.md)
    rowMin: t.touch.hero - t.space[4], // 72 (lead-list-item.md)
    dot: t.space[2], // 8 (incomplete marker)
    errorBar: t.space[1], // 4 (error row edge)
    scanRing: t.space[1], // 4 px ring of the scan button
    emptyIllustration: t.touch.hero + t.space[2], // 96 (empty-state.md)
    signatureHeight: t.touch.hero * 2, // signature pad
    frameCorner: t.space[8], // camera frame corner length
    progress: t.space[1], // progress bar height
    avatarSm: t.space[8], // 32: initials on the first bubble of a note run
    sheetHandle: { width: t.space[10], height: t.space[1] }, // bottom sheet grab handle
    hintRow: t.touch.booth, // fixed row for ConversationHint: two support lines + action, never grows (no layout shift)
    skeletonLine: t.space[3], // quiet placeholder bar while the lookup runs
    bubbleMax: 0.8, // note bubbles take at most 80 % of the row width
    logoHeader: t.space[10], // 40: lead list header lockup; wordmark ascenders ~19 px, as tall as the title type (docs/design/brand.md)
  };
}

/** Colour triple for a role base name from the vocabulary: fg = role, subtle = role-subtle, on = on-role. */
export function roleColors(t: Theme, role: string): { fg: string; subtle: string; on: string } {
  const camel = (s: string) => s.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
  const c = t.color as unknown as Record<string, string>;
  return { fg: c[camel(role)]!, subtle: c[camel(`${role}-subtle`)]!, on: c[camel(`on-${role}`)]! };
}

/** Longest wait for the dev-client font registration before the app renders anyway. */
const FONT_WAIT = 3000;
const ThemeCtx = createContext<Theme>(themeOf("studio"));
const PrefCtx = createContext<{ preference: ThemePreference; setPreference: (p: ThemePreference) => void }>({
  preference: "system",
  setPreference: () => {},
});

/**
 * The choice persists on the device and switches live: every screen reads useTheme(), so a new
 * preference re-renders the tree with the other token set, no restart. `mode` forces a theme (gallery, tests).
 */
export function ThemeProvider({
  children,
  initial = "system",
  mode,
}: {
  children: ReactNode;
  initial?: ThemePreference;
  mode?: ThemeMode;
}) {
  const scheme = useColorScheme();
  const [preference, setPref] = useState<ThemePreference>(initial);
  useEffect(() => {
    if (mode) return;
    let live = true;
    void loadPreference(SecureStore).then((p) => live && setPref(p));
    return () => {
      live = false;
    };
  }, [mode]);
  const setPreference = (p: ThemePreference) => {
    setPref(p);
    void savePreference(SecureStore, p);
  };
  // dev client: register the bundled faces from Metro first (a client built before a face was added lacks it
  // natively). Text is held back until then (at most FONT_WAIT ms): text measured with the fallback face and
  // drawn with the real one gets cut on Android. Release builds have the faces embedded and never wait.
  const [fontsIn, setFontsIn] = useState(!__DEV__);
  useEffect(() => {
    if (!__DEV__) return;
    let live = true;
    const done = () => live && setFontsIn(true);
    const timer = setTimeout(done, FONT_WAIT);
    registerFonts().then(done, done);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  const resolved: ThemeMode = mode ?? resolveMode(preference, scheme);
  const pref = useMemo(() => ({ preference, setPreference }), [preference]);
  const th = themeOf(resolved);
  return (
    <PrefCtx.Provider value={pref}>
      <ThemeCtx.Provider value={th}>
        {fontsIn ? children : <View style={{ flex: 1, backgroundColor: th.color.bg }} />}
      </ThemeCtx.Provider>
    </PrefCtx.Provider>
  );
}

export const useTheme = () => useContext(ThemeCtx);
// @relation(US-124, scope=range_start)
/**
 * Colour roles replaced below this point (the customer accent, only where it passed the contrast gate
 * for the current theme: src/branding/CustomerBrand.tsx). null leaves the theme as it is.
 */
export function ThemeColorOverride({
  colors,
  children,
}: {
  colors: Partial<Theme["color"]> | null;
  children: ReactNode;
}) {
  const t = useTheme();
  const v = useMemo(() => (colors ? ({ ...t, color: { ...t.color, ...colors } } as Theme) : t), [t, colors]);
  return <ThemeCtx.Provider value={v}>{children}</ThemeCtx.Provider>;
}
// @relation(US-124, scope=range_end)
/** Read / change the theme choice (Settings → Appearance). */
export const useThemePreference = () => useContext(PrefCtx);
/** Status-bar icon style for the current theme ("light" icons on dark surfaces). */
export const statusBarStyle = (t: Theme): "light" | "dark" => (isDarkMode(t.mode) ? "light" : "dark");

type Weight = keyof Theme["font"]["weight"];
/**
 * Face of a text style from the theme's skin: a bundled font file per weight (no fontWeight then, Android picks
 * the file), or the platform font with fontWeight when the face is "system". Titles use the display face.
 */
function face(t: Theme, weight: Weight, display: boolean) {
  const f = display ? t.font.face.display : t.font.face[weight];
  return f === "system" ? { fontWeight: t.font.weight[weight] as "400" | "500" | "600" | "700" } : { fontFamily: f };
}
/** Title role extras from the skin: case and letter spacing (tracking is in em). */
function titleStyle(t: Theme, size: number) {
  return { textTransform: t.font.case.title as "none" | "uppercase", letterSpacing: size * t.font.tracking.title };
}
const DISPLAY_SIZES: ReadonlySet<string> = new Set(["xl", "2xl", "3xl", "display"]);

/**
 * Typographic role (XG-VA-2): title · body · support · caption, the only four sizes a booth screen uses.
 * `label` = a section header: the support size with the skin's label face, case and letter spacing (Studio:
 * mono uppercase, wide; the base themes: the text face at the weight asked for, as before). No fifth size.
 */
export type TypeRole = keyof Theme["type"]["phone"] | "label";
export function typeRole(t: Theme, role: TypeRole, weight: Weight = "regular") {
  if (role === "label") return labelStyle(t, weight);
  const size = t.type.phone[role];
  const title = role === "title";
  return {
    fontSize: size,
    lineHeight: Math.round(size * t.font.lineHeight.snug),
    ...face(t, weight, title),
    ...(title ? titleStyle(t, size) : null),
  };
}
function labelStyle(t: Theme, weight: Weight) {
  const size = t.type.phone.support;
  const f = t.font.face.label;
  return {
    fontSize: size,
    lineHeight: Math.round(size * t.font.lineHeight.snug),
    ...(f === "system" ? face(t, weight, false) : { fontFamily: f }),
    textTransform: t.font.case.label as "none" | "uppercase",
    letterSpacing: size * t.font.tracking.label,
  };
}

/** Text style helper: size + line height + weight from the font tokens. */
export function font(t: Theme, size: keyof Theme["font"]["size"], weight: Weight = "regular") {
  return {
    fontSize: t.font.size[size],
    lineHeight: lineHeight(size, "snug"),
    ...face(t, weight, DISPLAY_SIZES.has(size)),
  };
}

/**
 * Text style of a TextInput: size + face of the role, NO line height and no Android font padding.
 * Android draws the placeholder with its own layout that ignores React Native's line-height span and keeps the
 * font padding, so a TextInput styled with typeRole() put its placeholder a few px lower than the typed text and
 * than the icon next to it (Team search, seen on a phone). Without both, text and placeholder share the
 * ascent..descent box; the caller centres it (textAlignVertical "center", no vertical padding, full row height).
 */
export function inputText(t: Theme, role: TypeRole = "body", weight: Weight = "regular") {
  const { lineHeight: _drop, ...rest } = typeRole(t, role, weight);
  return { ...rest, includeFontPadding: false, paddingVertical: 0 };
}
