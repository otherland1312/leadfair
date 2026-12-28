# ADR-039: Tests carry requirement and story ids, CI gates on them

## Status

Accepted

## Context

Requirements (REQ-F-nnn, REQ-NF-nnn), test cases (TST-nnn) and user stories with acceptance criteria (US-nnn/ACn) must stay connected to the code that proves them. Otherwise coverage claims drift.

## Decision

- Tests name the ids they prove in their test names or tags: `REQ-…`, `TST-…`, `US-xxx/ACn`. Maestro device flows carry the same tags.
- `requirements/ids.json` is the registry of known ids. The trace gate (`pnpm trace:gate`, `tools/trace/trace.ts`) fails on unknown ids in `.ts` and `.sql` files and on a TST cited without its REQ.
- The story gate (`pnpm gate:stories`) reads the JUnit results of all suites and fails when an acceptance criterion in scope has no passing tagged test, unless it is on the baseline allow-list (`requirements/stories-baseline.json`), which may only shrink.
- Device evidence is committed as Maestro JUnit under `requirements/evidence/`, because CI has no emulator.

## Consequences

- A new ADR or SPEC id cited in code must also be added to `requirements/ids.json`, or the trace gate fails.
- See `requirements/README.md` for the files and commands.
