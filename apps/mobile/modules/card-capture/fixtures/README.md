# Card-capture fixtures

Synthetic images for the fixture build and the detector checks. No real person or company: names are random
combinations of common names, companies are made-up word pairs, e-mail and web addresses use the reserved `.example`
domain, and phone numbers come from ranges reserved for fiction or from prefixes no numbering plan allocates (the eval
card generator, `eval/src/generate`).

| Path | Content | Made by |
|---|---|---|
| `cards/`, `empty/`, `codes/`, `labels.json` | Cards on cluttered desks with exact corners, scenes without a card, badge and QR frames | `node generate.ts` |
| `heldout/` | Scenes the detector is never tuned on, evaluated only | `node heldout/generate-heldout.ts` |
| `rot/` | `fx-01` turned 90°, `fx-05` turned 180°, `fx-09` scaled to 4032 × 3024 as a phone photo for the share flow, a phone (no card) | by hand from `cards/` |

Both generators need Chromium from Playwright (`npx playwright install chromium`, or `CHROME_PATH`). Pixels depend
on the Chromium version and installed fonts; corners and labels do not. After a change, run the replay check:
`apps/mobile/e2e/capture/tools/replay.sh synth` and `replay.sh heldout` (needs a JDK).
