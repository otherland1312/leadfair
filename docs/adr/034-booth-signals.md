# ADR-034: Booth signals: an outbox with pluggable delivery channels

## Status

Accepted

## Context

Several features notify people: a conversation handed over, a mention in a note, a call for help at the booth, a key-account visitor, a top lead. Channels differ (phone push, e-mail, Microsoft Teams cards) and more will come. A notification must not be lost when a write commits, nor sent when it rolls back, and must not carry personal data through third-party services.

## Decision

- `booth_signal` is an outbox: one row per tenant and dedupe key, written in the causing transaction. The row holds ids, recipient member ids and keys, not lead content.
- Delivery is a job fan-out: one delivery job per signal and channel. A channel implements `SignalChannel` (`packages/domain/src/signal.ts`): an id, the kinds it handles, and `deliver()` returning sent, skipped, retry or failed.
- Display text (company, colleague's first name) is resolved at delivery time, so an erased or changed record is never sent stale.
- Delivery is at least once per signal and channel. A collapse key lets the receiving side replace a repeated notification.
- Channels today: push (`apps/api/src/push/`, with a mock provider for development and an FCM provider), and Teams cards (`apps/api/src/teams/`). The registry is `apps/api/src/signals/channels.ts`.
- A maintenance job removes old signals and their delivery rows.

## Consequences

- A new channel is one class plus its registration. The emitters do not change.
- FCM on Android needs the project's own service configuration file, which is not in the repository.
