# requirements/

Files that the trace and story gates read. They are generated from the sources in `docs/requirements` (StrictDoc) and
must not be edited by hand, except where the table says so.

| File | What | Written by |
|---|---|---|
| `ids.json` | the id registry: REQ, TST (with the gated ones), SPEC, ADR, XG, ARCH | `pnpm trace:sync` from `docs/requirements`, `docs/adr`, `docs/spec` |
| `stories.json` | every user story with round, status, ui flag and acceptance criteria (hash-locked) | `pnpm trace:stories-sync` from `docs/requirements/stories.sdoc` |
| `decisions.json` | the decision ids a story may name when it leaves round "now" | `pnpm trace:stories-sync` from `docs/requirements/decisions.sdoc` |
| `stories-baseline.json` | allow-list of now-ACs and ui stories that fail today; may only shrink | `node tools/trace/stories-gate.ts --write-baseline`, reviewed in the pull request |
| `usability.json` | latest usability review per ui story (schema in `tools/trace/usability.ts`) | by hand, after a review |
| `api-parity.json` | console actions and their public API counterparts | by hand |
| `evidence/*.xml` | committed device test results (see `evidence/README.md`) | the device runs |

CI fails when a generated file differs from its source (`node tools/trace/sync-ids.ts --check`,
`node tools/trace/stories-sync.ts --check`).

Link tests with StrictDoc markers around the test, `@relation(US-xxx-ACn, REQ-..., TST-..., scope=range_start)` ...
`scope=range_end`, or one `scope=file` marker on the first line of a Maestro flow (see docs/development.md). `pnpm gate:stories` runs the story gate over every `junit-*.xml` in the repository root.
