# @leadfair/design-tokens

The one place where visual decisions live. The Expo app, the web dashboard and
`docs/design/preview.html` all read from here. Change a token, run the build, and all three change.

## Change the design in 3 steps

1. Edit `tokens.json`. Example: make the brand green.
   ```json
   "theme": { "light": { "brand": { "$value": "{palette.green.700}" } } }
   ```
2. Run the build:
   ```sh
   pnpm --filter @leadfair/design-tokens build    # or: node --experimental-strip-types src/build.ts
   ```
   The build checks contrast first. If a pair in `contrast-pairs.json` is below WCAG AA, it stops,
   names the pair and writes nothing.
3. Commit `tokens.json` and `dist/` together (and `docs/design/preview.html`, which the build
   refreshes). Both apps pick up the change on their next build or hot reload.

To try values before you edit, open `docs/design/preview.html`. Its token playground changes the brand hue,
corner radius and base font size live, shows the contrast, and prints a `tokens.json` patch to paste.

## Files

| File | What it is |
|---|---|
| `tokens.json` | Source. W3C Design Tokens (DTCG) format: `$value`, `$type`, `{alias}` references |
| `contrast-pairs.json` | Every foreground/background pair the components use, with the WCAG level it must meet |
| `src/build.ts` | Build plus guards: contrast, theme parity. `--check` exits 1 if any output is stale |
| `src/tokens.test.ts` | node:test: contrast (REQ-NF-022, booth 7:1, contrast theme), parity, type/rhythm, timing, outputs up to date |
| `dist/tokens.css` | CSS custom properties `--lc-*`; light by default, dark via `prefers-color-scheme` and `[data-theme]` |
| `dist/tokens.ts` | Typed object for React Native / Expo and TS: `tokens`, `theme(mode)`, `cssVars(mode)`, `lineHeight()` |
| `dist/tailwind-preset.cjs` | Tailwind v3 / NativeWind v4 preset; colours point at the CSS variables |
| `dist/nativewind.css` | Colour variables with only the selectors NativeWind understands |

Never edit `dist/`. The test fails if `dist/` does not match `tokens.json`.

## Why JSON (DTCG) and not a TS object

The source is data, not code. Design tools (Figma Tokens Studio, Style Dictionary) read DTCG
directly, so a designer can own the file later without touching TypeScript. The typed TS object is
generated, so the apps still get autocompletion and type errors on unknown roles.

## Structure and naming rules

- **Two layers.** `palette.*` holds raw colours (`palette.cobalt.600`). `theme.light.*` and
  `theme.dark.*` hold **roles** (`brand`, `surface`, `danger`). Components use roles only, never
  palette values. To recolour, point a role at a different palette value.
- **All themes (light, dark, contrast) have the same role names.** The build fails if one theme lacks a role.
- **Role names describe the job, not the look**: `danger`, not `red`; `muted`, not `gray-600`.
- **Pairs:** `on-x` is the text/icon colour on a fill of `x` (`on-brand` on `brand`). `x-subtle`
  is a tinted background; text on it uses `x` (`danger` text on `danger-subtle`).
- **Kebab-case in JSON and CSS** (`surface-sunken`, `--lc-color-surface-sunken`); **camelCase in TS**
  (`tokens.color.light.surfaceSunken`).
- **CSS prefix `--lc-`** plus the group: `--lc-color-*`, `--lc-space-*`, `--lc-radius-*`,
  `--lc-font-size-*`, `--lc-shadow-*`, `--lc-duration-*`, `--lc-ease-*`, `--lc-touch-*`, `--lc-z-*`.
- **Scales are t-shirt sizes or 4 px steps.** `space.4` = 16 px. Do not add one-off values; if a
  component needs a new value, add it to the scale and say why in `$description`.
- **New colour pair in a component → add a row to `contrast-pairs.json`.** That is what makes the
  build guard real.

## v0.2 additions

| Group / file | What | Why |
|---|---|---|
| `theme.contrast` | Third theme: near black on white, darker status/brand; text ≥ 7:1, ui ≥ 4.5:1 | Outdoor light (XG-AX-4) |
| `status-*`, `visitor-*`, `bubble-*`, `rating-*`, `highlight-diff` | New roles in all three themes | One sync vocabulary, audience switch, notes, discreet rating |
| level `booth` in `contrast-pairs.json` | 7:1 for status, toasts, consent, visitor, rating | Booth-critical text (XG-AX-4) |
| `type.phone.*`, `type.console.*` | The four sizes a screen may use | Hierarchy (XG-VA-2) |
| `rhythm.*`, `icon.*` | Spacing roles on the 4/8 grid; icon sizes | XG-VA-3, VA-4 |
| `timing.*`, `motion.duration.undo-window`, `motion.press.*`, `feedback.*` | Feel: timeouts, debounce, undo, pressed style, haptics | The feel is controllable from this file too |
| `layout.*`, `density.*`, `z.sheet`, `z.coach` | Thumb zone, sheet height, console row density, layers | Thumb reach, dense console lists |
| `src/vocab.ts` (`./vocab`) | Sync states, ratings, contact types: words EN/DE, icons, colour roles | Same words on phone and console |
| `src/format.ts` (`./format`) | `{name}` + ICU plural formatter for both catalogues | Correct plurals |
| `src/notes.ts` (`./notes`) | Note-log order and runs | Same note log on phone and console |
| `src/lint/` + `lint-baseline.json` | Tokens-only, font budget, Pressable, spinner guards (`pnpm lint:ui`) | XG-VA-1..3, SM-2, SM-4 |

## Stylized themes and skins (2026-11-30)

| Group / file | What |
|---|---|
| `theme.editorial`, `theme.fair`, `theme.nocturne`, `theme.nordic` | Colour roles, same names as light; all contrast pairs pass (booth 7:1 included) |
| `skin.<mode>` | Per-theme overrides of `radius.*`, `elevation.*`, `font.family.*`, `font.face.*`, `font.tracking.title`, `font.case.title`, `type.phone.title`. The build fails if a skin names a path that is not a base token or a theme that does not exist |
| `font.face.*` | React Native font file per weight (`system` = platform font + fontWeight). Must exist in `fonts/` (build guard); `apps/mobile/app.json` bundles the same list (test) |
| `fonts/` | Unmodified OFL files (Noto Serif, Noto Serif Display, Fira Sans, Fira Sans Condensed) + licence texts; `dist/tokens.css` declares them with `@font-face` |
| `dist/tokens.ts` | `theme(mode)` merges the skin; `themeModes` lists every theme; `Theme` widens literal values (a skin changes values, never keys) |
| `dist/tokens.css` | `:root[data-theme="<mode>"]` for each stylized theme: colours plus skin variables; never chosen by the OS |

## Studio theme and the label role (2026-11-30)

| Group / file | What |
|---|---|
| `theme.studio`, `theme.studio-dark` | The Expo dev-launcher look: neutral off-white / near-black (`palette.carbon`), white / #1C1C1E cards, ink primary (black on light, inverted on dark: a black button on near-black fails `brand/surface` 3:1), one cool blue (`palette.azure`) for links, selection, focus and the capture frame |
| `skin.studio`, `skin.studio-dark` | Same skin: radii 12/20/24/28 (cards 24, controls 20), flat cards, Inter for text and titles, JetBrains Mono uppercase with 0.1 em tracking for labels |
| `font.face.label`, `font.case.label`, `font.tracking.label`, `font.family.label` | The label role (section headers). Base themes: text face, no case, no tracking (unchanged look). Size is always `type.phone.support`, so it never adds a size (lint counts it as support) |
| App: System | Follows the OS with the Studio pair (`SYSTEM_PAIR` in `apps/mobile/src/theme-prefs.ts`); the old light/dark stay selectable as Cobalt. The console's System (CSS `prefers-color-scheme`) is unchanged; Studio is in its menu |

## Decisions in v0.1 (change freely)

| Decision | Value | Reason |
|---|---|---|
| Brand | cobalt `#2149D4` (light), `#7593FF` (dark) | Calm, confident, high contrast on white and in sun glare |
| Accent | signal lime `#C9EB3F` | Capture confirmation; visible on the black viewfinder (15:1). Fill only, never text on light bg |
| Body size (mobile) | 17 px | iOS default; booth staff read at arm's length |
| Control outline | 2 px, `border-strong` (≥ 3:1) | Hairlines vanish under hall lighting |
| Touch | min 48, booth 56, hero 88 | Standing, one hand, sometimes gloves |
| Motion | 120 / 200 / 320 ms | Feedback lands inside the 2 s scan loop; zero with reduced motion |
| Fonts | system stack | No download at the booth; Inter if bundled later |
| Haptics | `feedback.*` | Kept here so one file controls the feel too |

## Consuming the tokens

**Expo / React Native**
```ts
import { theme } from "@leadfair/design-tokens";
import { useColorScheme } from "react-native";
const t = theme(useColorScheme() ?? "light");
<Pressable style={{ minHeight: t.touch.booth, borderRadius: t.radius.md, backgroundColor: t.color.brand }} />
```
With NativeWind: `presets: [require("@leadfair/design-tokens/tailwind")]` in `tailwind.config.js`, and
`@import "@leadfair/design-tokens/nativewind.css";` in `global.css`, then `className="bg-brand text-on-brand min-h-touch-booth rounded-md"`.
If NativeWind does not pick up the `@media` dark block, set the variables at the root with
`vars(cssVars(colorScheme))` from `nativewind`.

**Web dashboard**
```ts
import "@leadfair/design-tokens/css";       // once, at the app entry
```
Then use `var(--lc-color-brand)` in CSS, or the Tailwind preset. Force a theme with
`<html data-theme="dark">`; without the attribute the OS setting wins.
