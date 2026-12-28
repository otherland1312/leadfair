# SPEC-26: LLM gateway

## Purpose

The single way to call language models: routing, EU residency, prompt versions, structured output, budgets, data minimisation and record and replay.

## Interfaces

- `Gateway` and the `LLMClient` interface in `packages/llm-gateway`. A request names task, prompt version, model, inputs, schema and tenant.
- Providers: Bedrock EU (production), direct Anthropic API and the Claude Code command line (development and tests only), mock and replay.
- Task configuration in `packages/llm-gateway/src/tasks.ts`.

## Data owned

Per-call records (task, prompt version, model, route, region, tokens, cost, latency, request hash, error kind).

## Behaviour and rules

- Residency guard (ADR-009): EU tenants only reach EU routes. A violation is a hard error.
- Budget: a per-tenant monthly budget is checked before every call, with one warning at 80 percent.
- Replay: responses are keyed by a hash of task, prompt version, model and canonical inputs (ADR-037).
- Only the fields a task needs are sent. Stored records hold hashes and metadata, not content.
- Errors returned or stored carry kind and status only.

## Requirements

REQ-NF-031, REQ-NF-041, REQ-NF-060, REQ-NF-062, REQ-NF-063, REQ-NF-065, REQ-NF-066, REQ-NF-067, REQ-NF-075

## Status

Partly built. Not built: a repair retry for invalid structured output, Langfuse tracing, a second provider.

## Code

`packages/llm-gateway/src/`, `packages/extraction/src/`, `apps/api/src/runtime.ts` (budget guard, call records), `eval/`
