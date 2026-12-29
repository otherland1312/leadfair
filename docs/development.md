# Development

## Set up

Node 26, pnpm 12 (`corepack enable`) and Docker. Then the quick start of the [README](../README.md):
`pnpm install`, `cp .env.example .env && pnpm setup:env`, `pnpm db:up`, `pnpm db:setup`, `pnpm start`.

`pnpm dev:api` runs the API with file watching, `pnpm dev:console` the console with hot reload (it proxies `/api` to the
API port). `docker compose --profile idp up -d` adds a local Zitadel, `--profile mail` a Mailpit mail catcher,
`--profile billing` stripe-mock, `--profile sync` PowerSync.

### Offline sync locally

```bash
docker exec <db container> psql -U postgres -c "alter system set wal_level = logical" && docker restart <db container>
pnpm db:setup      # roles, projections, the publication sync_feed
pnpm sync:setup    # checks wal_level, caps slot WAL, creates the sync database <LEADFAIR_DB>_sync
pnpm sync:up       # PowerSync on :8792
```

New Postgres volumes from `docker-compose.yml` already start with logical replication.

### Phone app

```bash
cd apps/mobile
npx expo run:android   # first time: builds the development client (native SQLite, camera module)
npx expo start         # Metro for the development client (Expo Go does not work: PowerSync needs native SQLite)
```

`EXPO_PUBLIC_API_URL` points the app at your API. More in [apps/mobile/README.md](../apps/mobile/README.md).

## Tests

| Suite | Command | Needs | Time (16 cores) |
|---|---|---|---|
| Typecheck | `pnpm typecheck` | nothing | seconds |
| Unit | `pnpm test:unit` | nothing (a JDK 17 for the card-detector test) | about 30 s |
| Integration | `pnpm test:int` | Postgres from `pnpm db:up`, `.env` | about 10 to 15 min |
| Connector chaos | `pnpm test:chaos` | nothing | about 90 s |
| Live sync | `pnpm test:powersync` | Docker, `db:setup`, `sync:setup` | a few minutes |
| API contract | `pnpm test:contract` | Postgres, uv (Schemathesis is fetched by `uvx`) | a few minutes |
| Console end to end | `pnpm test:console` | Postgres, Playwright Chromium, stripe-mock | a few minutes |
| Load | `pnpm test:load` | Postgres | a few minutes |
| Perf (card capture time bound, US-203/AC1) | `pnpm test:perf` | Postgres, a quiet machine | about a minute |
| CRM contract, live | `pnpm contract:live` | vendor sandbox credentials | |
| Device flows | `apps/mobile/e2e` (Maestro) | Android emulator and a development build | |

Integration tests run the real API, real Postgres with row-level security as the app role, and real job workers,
against in-process HubSpot and Salesforce simulators. Each run recreates `TEST_DATABASE_NAME` and stays within a
connection budget (`TEST_PG_MAX_CONNECTIONS`), so several runs can share one Postgres server.

The CRM connector fixtures are recorded against the simulators (`pnpm contract:record`). The card-reading eval replays
recorded model answers: `pnpm eval:extraction` ([eval/README.md](../eval/README.md)).

## Requirements and the gates

Requirements, test cases, user stories and product decisions are StrictDoc files in
[`docs/requirements`](requirements). Architecture decisions are in [`docs/adr`](adr), specs in
[`docs/spec`](spec), experience goals (`XG-*`) in [experience-goals.md](spec/experience-goals.md). Render the
requirement pages locally with `docs/requirements/render.sh <empty folder>` (needs uv). `docs/site/build.sh <empty folder>`
builds the whole GitHub Pages site: the start page from [`docs/site`](site) at the top and the requirement pages in
`requirements/`. It fails when a file that the start page points to is missing.

Tests carry ids in their names: `REQ-F-002`, `TST-031`, or a story and acceptance criterion `US-208/AC2`. Comments
may also cite `SPEC-nn`, `ADR-nnn` and experience goals `XG-SM-1`.

In `docs/requirements/stories.sdoc` each acceptance criterion is its own `[CRITERION]` node inside its `[[STORY]]`, with
UID `US-208-AC2`, a LEVEL and a STATEMENT. The tags in the tests are the only place that says which test proves which
criterion. When the pages are rendered, `tools/trace/criteria-tests.ts` reads these tags and lists the tests under
each criterion, linked to their source lines.

- **Trace gate** (`pnpm trace:gate`, `tools/trace/trace.ts`): every cited REQ, TST, SPEC, ADR, XG and ARCH id exists, and
  a test that cites a TST also cites its requirement. With JUnit files it also fails when a gated test case fails.
- **Architecture gate** (`pnpm trace:arch`, `tools/trace/arch.ts`): `docs/requirements/architecture.sdoc` matches the
  repository and the C4 levels (system, container, component, unit). Every element has a parent one level up, every
  SOURCE path and listed test exists and lies inside its container, every container names how it is deployed, every
  consumer of an interface has an integration test or a listed gap, a call from another container names its
  technology, every evidence text of a scenario occurs in its file, the generated diagrams are current
  (`node tools/trace/arch-diagrams.ts` writes them), and every built requirement is allocated to a unit.
- **Story gate** (`pnpm gate:stories`, `tools/trace/stories-gate.ts`): every acceptance criterion of a story in round
  "now" has a passing test at its level or higher, no tagged test of such a story fails, a story leaves "now" only with
  a decision, and a ui story has a usability review. Failures that are known today are on an allow-list
  (`requirements/stories-baseline.json`) that may only shrink.

After you change a `.sdoc` file run `pnpm trace:sync` and `pnpm trace:stories-sync` and commit the files they write in
`requirements/`. CI fails when they are out of date.

## CI

`.github/workflows/tests.yml` runs on every push to `main` and every pull request:

| Job | What |
|---|---|
| quick | design tokens, design-system lint, typecheck, requirement sync checks, unit tests, trace and architecture gates, eval replay |
| secrets | gitleaks over the whole history (`.gitleaks.toml`) |
| build | console build, mobile typecheck and Metro bundle, container image |
| chaos | 10,000 fault-injected runs per CRM connector |
| integration | the integration suite in 3 shards, each with its own Postgres |
| sync-contract | live PowerSync from zero, Schemathesis against `/v1` |
| console-e2e | Playwright and axe against a fresh API |
| gates | trace gate and story gate over the JUnit of all jobs (report only on pull requests) |

`release.yml` runs the same tests for a tag `vX.Y.Z`, checks the tag against `package.json` and publishes the release
with the notes from `CHANGELOG.md`. `requirements.yml` publishes the requirement pages on GitHub Pages.

Device flows need an emulator, which the GitHub runners do not have. Their JUnit results are committed in
`requirements/evidence` and count for the story gate.
