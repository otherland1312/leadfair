# ADR-008: LLM provider and model tiering

## Status

Accepted, amended

## Context

Several tasks need an LLM: card extraction, later voice-to-field mapping, translation, scoring summaries, enrichment and mapping suggestions. Quality, latency and cost differ by model.

## Decision

- Anthropic Claude, called only through our LLM gateway (SPEC-26).
- Haiku is the default for structured extraction. Sonnet handles low-confidence fallback with image input and harder tasks. Opus is not in the per-lead path.
- Prompt caching on the system prompt and schema. Structured outputs through the output format parameter.
- The gateway interface is provider neutral, so another provider can be added without touching callers.

Alternatives considered: OpenAI, Mistral as primary, self-hosted open models.

## Consequences

- Model choice is per task and versioned in configuration. Every change is gated by the evaluation suite.
- Provider lock-in is low, because schemas and evaluations are ours.

## As built

- Tiering as designed: Haiku 5.5 fast path, Sonnet 5.5 escalation (`packages/extraction`, `packages/llm-gateway`).
- Extraction runs with thinking off, effort low, the system prompt as a cache breakpoint and the schema as structured output. The thinking setting is mapped per model because the models accept different values.
- Providers: Bedrock EU (ADR-009) for production. Two providers exist for development and tests only: the direct Anthropic API (needs `LLM_ALLOW_NON_EU_DEV`) and `ClaudeCodeProvider`, which runs the `claude -p` command line for live evaluations. Both are refused when `NODE_ENV=production`. Any `LLM_MODE` other than `live` is refused in production too.
- `ClaudeCodeProvider` never reads stored credentials, removes API keys from the child environment and runs with tools disabled in an empty working directory. Its latency and cost are not representative of the API route.
- Record and replay fixtures are keyed by task, prompt version, model and inputs. A prompt change makes every fixture miss, so CI fails until new fixtures are recorded. See ADR-037.
- Stored errors carry only kind and status, never provider text.
