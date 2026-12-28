# ADR-006: Event bus

## Status

Accepted, amended

## Context

Domain events drive webhooks, notifications and side effects. They must be atomic with the database write that causes them.

## Decision

A transactional outbox in Postgres (`outbox_event`, written in the same transaction). A dispatcher fans out to the consumers. Versioned event types. Consumers are idempotent by event id. Move to a message broker only when volume or the number of consumers requires it.

Alternatives considered: Kafka, SNS and SQS, EventBridge.

## Consequences

- No extra infrastructure at the start.
- At-least-once delivery, so every consumer must be idempotent.

## As built

- `outbox_event` exists. Webhook fan-out happens in SQL: `webhook_emit()` writes the outbox event, one delivery per matching subscription and the delivery jobs, all in the writer's transaction. Deferred constraint triggers on the lead tables emit `lead.*` events.
- There is no separate dispatcher process. Jobs are enqueued transactionally instead (ADR-005).
- Booth signals (hand-over, mentions, help requests, key-account alerts) use their own outbox table with pluggable delivery channels. See ADR-034.
- The CloudEvents envelope was not adopted. Webhook payloads follow the Standard Webhooks specification (SPEC-18).
