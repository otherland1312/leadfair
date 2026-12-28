# tools/design: screenshot harness

Scripts that render the design system and the console and take screenshots. They are developer tools, not part of
the app build. Run them from the repository root.

| Command | Script | Output |
|---|---|---|
| `pnpm design:showcase` | `showcase.spec.ts` (Playwright, real API + console) | `docs/screenshots/console-*.png` (committed) |
| `pnpm design:preview` | `shoot-preview.mjs` | `out/preview/` (the phone mock-ups of `docs/design/preview.html`, a token-playground check) |
| `pnpm design:gallery` | `build-gallery.mjs`, then `shoot-gallery.mjs` | `.out/` (static gallery pages), `out/gallery/<cluster>/` |
| `pnpm design:screens` | `console-pages.spec.ts` (Playwright, real API + console) | `out/pages/<cluster>/`, `out/pages/console-font-audit.json` |

`out/`, `.out/` and `.deps/` are git-ignored.

## Requirements

- The Playwright Chromium (`pnpm exec playwright install chromium`), or set `PW_CHROMIUM` to a Chromium binary.
- For `design:showcase` and `design:screens`: Postgres and a `.env` as for the console E2E tests
  (`tests/console/env.ts`). The run recreates the database `<TEST_DATABASE_NAME>_e2e` (or `E2E_DATABASE_NAME`) and
  starts the API on `E2E_PORT` (default 8797). The showcase run expects a fresh database.
- For `design:gallery`: `react-native-web` is a harness-only dependency, locked in `deps/package-lock.json` and
  installed with `npm ci` into `.deps/` on the first run, so the app's pnpm lockfile stays untouched.
