# ADR-035: One design-token source for phone and console

## Status

Accepted

## Context

The phone app and the console must look like one product, in light, dark and high-contrast themes, and status words must mean the same everywhere. Hand-copied colours and sizes drift.

## Decision

- `packages/design-tokens/tokens.json` is the only place that defines colours, type, spacing, sizes, motion and timing. A build step generates the code both apps use. Themes include light, dark and a contrast theme.
- Shared vocabulary for status words, ratings and contact types, and the ICU message formatter, live in the same package (`vocab`, `format`), so a screen never re-words a state.
- Guards stop the build: contrast checks on the themes and a design-system lint (`pnpm lint:ui`) with a ratchet baseline that only shrinks.
- A customer accent colour can replace the accent role only through one gate in the package, which keeps contrast valid.

## Consequences

- Visual changes start in `tokens.json`, see `docs/design/README.md`.
- The phone uses token style objects, not a CSS-in-JS framework, to keep build steps few.
