# Bedrock Mantle contract fixtures

**Not recorded from a live Bedrock endpoint.** No AWS credentials exist in the build environment.
These HTTP exchanges are constructed from the Claude Messages API reference (claude-api skill,
2026-11) and the `@anthropic-ai/bedrock-sdk` 1.1.1 Mantle client (endpoint, SigV4 service name).
They pin the contract our `BedrockEuProvider` relies on: request URL, signing scope, body shape,
response mapping and error classification.

On the first live run (`BEDROCK_LIVE=1 pnpm --filter @leadfair/llm-gateway test`), replace each
`response` with the recorded one and set `"provenance": "recorded <date>"`.
