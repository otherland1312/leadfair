# @leadfair/llm-gateway

The only way leadfair calls a language model. It picks a route per request, enforces the tenant's data
residency, records cost and latency, and can record and replay calls for offline tests. Server only.

## Routes

| Provider | Route | Region | When |
|---|---|---|---|
| `BedrockEuProvider` | Amazon Bedrock in an EU region (Claude Messages API) | `eu` | default for EU tenants (ADR-009) |
| `AnthropicDirectProvider` | Anthropic API | `global` | only with the operator switch `allowNonEu` **and** the tenant's stored opt-in |
| `ClaudeCodeProvider` (`./dev`) | the local Claude Code CLI | `global` | development and evaluation only |

The residency guard fails at construction and per request: a tenant with residency `eu` never reaches a non-EU
route, a `sovereign` tenant never reaches any Claude route. A violation is an error, never a silent fallback.

`ClaudeCodeProvider` is exported only from `@leadfair/llm-gateway/dev`, so production code cannot import it by
accident. It also refuses to start unless `LEADFAIR_ENV` is `dev` or `test` and `NODE_ENV` is not `production`.
It runs the `claude` CLI from `$CLAUDE_CLI` or `PATH` in an empty temporary directory with an allowlisted
environment (no API keys or database URLs), and never reads stored credentials.

## Public API

| Export | What |
|---|---|
| `Gateway` | `new Gateway(providers, { budget, onCall, allowNonEu })`; `complete(request)` |
| `LLMRequest`, `LLMResponse`, `LLMClient`, `LLMProvider` | provider-neutral types |
| `TASKS` | per-task model, prompt version, token budget, deadline and AI Act note (`card.extract.fast`, `card.extract.slow`, `note.promises`, `followup.*`) |
| `RecordReplayClient` | record or replay calls keyed by a hash of the request (`record`, `replay`, `record-missing`) |
| `costUsd`, `PRICES_USD_PER_MTOK` | cost per call |
| `devRoutesAllowed()` | the dev/test switch |
| `./dev` | `ClaudeCodeProvider` |

## Example

```ts
import { BedrockEuProvider, Gateway, TASKS } from "@leadfair/llm-gateway";

const gateway = new Gateway([new BedrockEuProvider({ awsRegion: "eu-central-1" })], {
  onCall: (record) => console.log(record.task, record.route, record.latencyMs),
});
const task = TASKS["card.extract.fast"];
const answer = await gateway.complete({
  task: "card.extract.fast",
  promptVersion: task.promptVersion,
  model: task.model,
  system: "...",
  user: [{ type: "text", text: "..." }],
  maxTokens: task.maxTokens,
  tenant: { id: "t-1", residency: "eu" },
});
```

## Tests

`node --test 'src/**/*.test.ts'` runs offline. One Bedrock smoke test is skipped unless AWS credentials are set.
`fixtures/` holds recorded CLI output (synthetic data only) and the follow-up draft evaluation set.
