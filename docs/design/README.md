# LeadFair design system

LeadFair is used in two places: on a phone at a trade-fair booth (bright hall, one hand, a visitor waiting) and in
a web console in the office. One token set drives both, so a change of colour, size or timing reaches the phone
app, the console and the preview page together.

![Console leads grid, light theme](../screenshots/console-leads-light.png)

## Where things are

| What | Where |
|---|---|
| Tokens (the one place to change the look) | `packages/design-tokens/tokens.json`, see its README |
| Logo, brand colours, icon, splash and favicon files | [`brand.md`](brand.md) (geometry `packages/design-tokens/src/brand.ts`, build `tools/brand/build.ts`) |
| Live preview and token playground | [`preview.html`](preview.html): open the file in a browser; it works offline |
| Component specs | [`components/`](components/) |
| Flow specs (scan, lead form, offline, setup wizard, CRM review) | [`flows/`](flows/) |
| Shared vocabulary (sync words, ratings, contact types), ICU formatter, note-log model | `packages/design-tokens/src/{vocab,format,notes}.ts` |
| Design-system lint and its ratchet baseline | `packages/design-tokens/src/lint/`, `packages/design-tokens/lint-baseline.json` |
| Screenshot harness | [`tools/design/`](../../tools/design/) |
| Screenshots of the running console and phone app, and the capture recording | [`docs/screenshots/`](../screenshots/) |

## Principles

1. **One action per screen.** The primary step is the biggest element and in thumb reach (bottom third).
2. **Readable at a glance, in a bright hall.** 17 px body text, 2 px control outlines, WCAG 2.2 AA contrast in
   every theme (REQ-NF-022). The token build enforces it.
3. **Nothing is ever lost, and the user can see that.** Every lead shows its sync state with icon, word and colour
   (REQ-F-037). Offline is a normal state, not an error.
4. **Recognition over training.** Big labelled chips instead of dropdowns, plain verbs on buttons ("Complete lead",
   not "Submit"), no hidden gestures for required steps. A first-time temporary worker completes a lead in 3 minutes
   or less (REQ-NF-021).
5. **Errors say what to do.** Every error message has a cause and a next action, in the user's language.

## Rules for every component

- Touch target at least `touch.min` (48), buttons and inputs `touch.booth` (56), gap at least `touch.gap` (8).
- Never colour alone: pair it with an icon, a word or a shape (WCAG 1.4.1).
- Visible focus: `border-width.focus` (3 px) ring in `focus`, 2 px offset (WCAG 2.4.7, 2.4.11).
- Support the OS text size up to 200 % without loss of content. Layouts wrap; they do not truncate required
  information (names may truncate when the full text is one tap away).
- Respect reduced motion: durations collapse to 0 (the token CSS does this).
- Every string is in a catalogue, English and German. German is about 30 % longer, so design for the German width.

## Themes

- **`light`, `dark`, `contrast`.** The contrast theme is for outdoor stands: every text pair reaches 7:1, every
  UI pair 4.5:1. On the web it follows `data-theme="contrast"` or the OS "more contrast" setting.
- **Booth contrast.** Pairs marked `booth` in `contrast-pairs.json` (status, toasts, consent, visitor, rating) must
  reach 7:1 in every theme; the token build stops otherwise.
- **Stylized themes.** `editorial` (paper, serif), `fair` (magenta, condensed capitals), `nocturne` (ink and brass,
  light display serif), `nordic` (stone, one orange, square corners), `studio` and `studio-dark`. Each is a pure
  token set: colour roles in `theme.<mode>`, shape and type in `skin.<mode>` (radius, elevation, font faces, title
  case and tracking). Users pick them in the app (Settings → Appearance, [`components/theme-picker.md`](components/theme-picker.md))
  and in the console top bar. Fonts are unmodified OFL files in `packages/design-tokens/fonts/`, bundled with the
  app and served with the console, never fetched from a third party.
- **Customer branding.** A workspace can show its own logo and an accent colour; the accent is used only in themes
  where all its contrast pairs pass. See [`brand.md`](brand.md#customer-logo-us-124).

## Type, rhythm and feel

- **Four sizes per screen.** `type.phone.{title,body,support,caption}` and `type.console.{title,section,body,caption}`
  are the sizes a screen may use. `rhythm.*` names the spacing roles (screen inset, section 24, group 12, tight 4,
  inline 8). Icons come from `icon.*`.
- **Feel tokens.** `timing.*` (lookup timeout, offline debounce, coach mark, autocapture hold, camera idle pause,
  dedupe window, stack undo, rating extend, status cross-fade), `motion.duration.undo-window`, `motion.press.*`,
  `feedback.*` (haptics), `layout.*`, `density.*`, `z.sheet` and `z.coach`.

## Feedback vocabulary (haptics and sound)

| Event | Haptic (`feedback.*`) | Sound | Visual |
|---|---|---|---|
| Card or badge captured | `capture` = impact-medium | optional tick (off by default) | accent flash on the frame + toast |
| Chip toggled | `select` = selection | none | fill change |
| Lead completed or synced | `success` = notification-success | none | success toast |
| Duplicate, missing required answer | `warning` = notification-warning | none | warning toast or inline message |
| Capture or sync failed | `error` = notification-error | none | error toast with an action |

## Strings

The phone app and the console each keep one catalogue per language, split into namespace files
(`apps/mobile/src/i18n/<area>.{en,de}.ts`, `apps/console/src/i18n/<area>.{en,de}.ts`) and merged in `catalogue.ts`.
A key belongs to exactly one namespace and its prefix. Messages are ICU: `{name}` placeholders and plurals
(`{n, plural, one {# lead} other {# leads}}`), formatted by `@leadfair/design-tokens/format`. Status words come
only from the shared vocabulary (`@leadfair/design-tokens/vocab`); a screen never words a status on its own.

## Guards

They run in `pnpm test:unit` and `pnpm lint:ui`. The last column names the experience goal each rule protects.

| Rule | Fails on | Protects |
|---|---|---|
| contrast (token build) | any pair below its level in any theme; booth pairs below 7:1; contrast theme below 7:1 | legibility, outdoor light |
| theme parity (token build) | a colour role missing in one theme | every theme is complete |
| `raw-color` | hex, `rgb()` or `hsl()` in app or console sources and `styles.css` | one visual language |
| `raw-size` | numeric style values (font size, padding, margin, gap, radius, border, width, height, position), raw icon sizes, px or rem in CSS | one visual language, rhythm |
| `font-budget` | more than 4 distinct font sizes in a phone screen, including the components it imports | calm hierarchy |
| `raw-pressable` | `Pressable` or `Touchable*` outside `PressableBase` | the same press feel everywhere |
| `spinner` | `ActivityIndicator` outside the allow-list | no waiting without a reason |
| `hermes-intl` | an `Intl.*` API other than Collator, DateTimeFormat and NumberFormat in phone code (the Hermes engine lacks them) | no crash on the phone |
| `literal-string` | literal UI text in JSX (the endonyms "Deutsch" and "English" excepted) | translated, plain words |
| `primary-button` | more than one primary button in one phone screen file | one clear next step |
| retired status words (i18n tests) | a catalogue value that is a retired status word ("Queued", "Synced", …) | one status vocabulary |
| console font audit (`pnpm design:screens`) | a console page with more than 4 computed font sizes inside `<main>` | calm hierarchy |
| i18n split (i18n tests) | a key or prefix in two namespaces; English and German keys or placeholders differ; a used key is missing | complete translations |

`pnpm lint:ui` is a ratchet. Existing findings in untouched files are listed in `lint-baseline.json` and only warn.
It fails on (1) any new finding, (2) any finding in a file changed since the merge base with the main branch (an
edited file loses its allowance; `DS_LINT_BASE` or `--base` picks another ref), (3) a stale baseline count, and
(4) a baseline that grew. `--update-baseline` only lowers counts. To exempt a line, put
`ds-lint-allow <rule>: <reason>` on it or on the line above.

## Screenshots

| Command | What it writes |
|---|---|
| `pnpm design:showcase` | The curated console screenshots in `docs/screenshots/`: a demo workspace with invented people and companies, light and dark |
| `pnpm design:preview` | Screenshots of `preview.html` (the phone mock-ups among them) into `tools/design/out/preview/` |
| `pnpm design:gallery` | The phone components (react-native-web, the real React Native files) and the console components, per theme (light, dark, contrast) and language, into `tools/design/out/gallery/`; fails on page errors or a missing cell |
| `pnpm design:screens` | Real console pages in three themes × two languages into `tools/design/out/pages/`, plus the console font-size audit |

`design:showcase` and `design:screens` use the console E2E environment (`tests/console/env.ts`: a recreated
database, the API on `E2E_PORT`). Everything under `tools/design/out/` is run output and is not committed.
The gallery runs without `Intl.PluralRules`, as the phone's JavaScript engine does, so a missing polyfill shows up
there. Details: [`tools/design/README.md`](../../tools/design/README.md).
