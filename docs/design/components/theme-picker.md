# Theme picker (Settings → Appearance / Darstellung)

Lets the user switch the whole app between token themes live, to try them at the booth.
Every option is a pure token set: colour roles in `theme.<mode>`, shape and type in
`skin.<mode>`. No screen has a per-theme override.

## Anatomy and size

- One radio row per option, in this order: System, Light, Dark, High contrast, Editorial, Trade fair, Nocturne, Nordic.
- Row: `touch.min` or taller, padding `space.2`, gap `space.3`, radius `radius.md`, outline `border-width.control`
  (`border`; `brand` when selected), fill `surface` (`brand-subtle` when selected; `surface-sunken` while pressed).
- Swatch 64 × 48 drawn from the **target** theme's tokens: page `bg`, a `surface` card with an `accent` dot and a
  `text` line, a `brand` bar, corners from that theme's radius (capped at the current theme's). System shows light
  and dark side by side.
- Name in `type.phone.body` (medium; semibold when selected), one line of character in `type.phone.support`
  (`muted`; `brand-text` when selected), a check-circle icon (`icon.lg`, `brand-text`) on the selected row.

## Behaviour

- Tap = switch now (ThemeProvider re-renders every screen; no restart) and persist on the device
  (`expo-secure-store`, key `lc.theme-preference`). Unknown stored values fall back to System.
- System follows the OS light/dark. The other options force their theme; the status-bar icons follow the
  chosen theme, not the OS.
- Accessibility: radiogroup "Appearance" with radio rows, label "<name>. <character line>", `checked` state.
- testIDs: `settings-appearance`, `theme-<mode>`, `theme-<mode>-selected`.

## Themes

| Mode | Name EN / DE | Character | Shape and type (skin) |
|---|---|---|---|
| `editorial` | Editorial / Feuilleton | warm paper, brown-black text, navy ink actions, saffron highlighter | radii 2/4/6, paper-edge shadows, Noto Serif text, Noto Serif Display titles at 30 |
| `fair` | Trade fair / Messe | poster black on white, process magenta actions, signal-yellow fills | radii 10/16/24, hard offset shadows, condensed extra-bold capital titles (Fira Sans Condensed), platform-font text |
| `nocturne` | Nocturne | blue-black ink, parchment text, brass actions, aqua capture spark | radii 8/14/22, deep diffuse shadows, system text, light Noto Serif Display titles at 30 |
| `nordic` | Nordic / Nordisch | stone greys, near-black text, one ember-orange accent | square corners (tags instead of pills), hairline shadows only, light Fira Sans titles at 30, platform-font text |

All four pass the token build: AA for every text pair, 7:1 for booth pairs (status, toasts, consent, visitor,
A/B/C rating), 3:1 for UI boundaries; the camera surface stays black with white controls in every theme.

## Microcopy

| EN | DE |
|---|---|
| Appearance | Darstellung |
| Light or dark, like the phone | Hell oder dunkel wie das Telefon |
| For bright halls and outdoors | Für helle Hallen und draußen |
