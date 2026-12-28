# ADR-016: Observability

## Status

Accepted, amended

## Decision

- OpenTelemetry for traces, metrics and logs, with the GenAI semantic conventions on LLM spans.
- Grafana for dashboards, Sentry for mobile and web errors, and Langfuse (self-hosted) for LLM traces, prompt versions, evaluation runs and cost.
- Logs carry no personal data by default: structured logging with redaction.

Alternatives considered: Datadog, CloudWatch only.

## Consequences

Langfuse is one more stateful component. It is accepted because evaluations are central to AI quality.

## As built

- JSON logs with request id, trace id and tenant id, and no personal data by convention (`apps/api/src/obs/log.ts`). Token-shaped strings are masked in error text and log lines.
- One trace id per lead.
- OpenTelemetry (HTTP and pg) loads with `node --import apps/api/src/obs/otel.ts` and is off by default.
- Every LLM call is recorded with task, prompt version, model, route, tokens, cost and latency.
- Grafana, Sentry and Langfuse are not wired. Error reporting from phones in the field is missing.
