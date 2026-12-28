# Bundled fonts (stylized themes)

Unmodified copies, SIL Open Font License 1.1. Bundled into the app (expo-font plugin) and served with the
console (`dist/tokens.css` @font-face). Never fetched from a network.

| File | Family | Licence | Used by |
|---|---|---|---|
| NotoSerif-Regular, NotoSerif-Bold | Noto Serif (noto-fonts 2026.11.01) | OFL 1.1, no reserved name (`LICENSE-OFL-Noto.txt`) | editorial |
| NotoSerifDisplay-Medium, NotoSerifDisplay-Light | Noto Serif Display | same | editorial titles, nocturne titles |
| FiraSansCondensed-ExtraBold | Fira Sans Condensed 4.301 | OFL 1.1, reserved name "Fira" (`LICENSE-OFL-Fira.txt`) | fair titles |
| FiraSans-Light | Fira Sans 4.301 | same | nordic titles |
| Inter-Regular, Inter-Medium, Inter-SemiBold, Inter-Bold | Inter 4.1 (static TTF from the release zip, `extras/ttf`) | OFL 1.1, no reserved name (`LICENSE-OFL-Inter.txt`) | studio, studio-dark (text and titles) |
| JetBrainsMono-Medium | JetBrains Mono 2.304 | OFL 1.1, no reserved name (`LICENSE-OFL-JetBrainsMono.txt`) | studio, studio-dark (section labels, the label role) |

Do not subset or rename the Fira files: a modified version may not keep the reserved name. A face listed in
`tokens.json` (`font.face`, `skin.*.font.face`) must have a file here; the build fails otherwise.

Fira is used for titles only: as body and button text on Android (RN 0.88, Fabric) some two-word labels were measured
a few px narrower than drawn and lost their last word ("Sign out" showed "Sign"); the platform font does not have
this, and Noto Serif (editorial body) showed no such case in the screenshots.
