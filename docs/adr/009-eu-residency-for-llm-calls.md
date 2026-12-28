# ADR-009: EU residency route for LLM calls

## Status

Accepted, amended

## Context

Customers need processing inside the EU, including LLM inference. Data residency options differ between the direct API and cloud platforms.

## Decision

Primary route: Amazon Bedrock in an EU region with EU-only inference. A second route on another EU cloud is an option for failover. The direct API with an EU residency setting becomes an option once such a setting is confirmed. A non-EU route is a per-tenant opt-in only.

## Consequences

- Some platform features (server-side web search, file storage, batch processing) may be missing on the EU route. Enrichment therefore uses our own search tools.
- Model availability can lag. The gateway routes per model.

## As built

- `packages/llm-gateway/src/providers.ts` implements a Bedrock provider with `@anthropic-ai/bedrock-sdk` against the Bedrock Mantle endpoint of an `eu-*` region. Construction refuses other regions. A base URL override outside that endpoint is refused, and no bearer token is read from the environment.
- Model ids default to the Mantle form. An EU inference-profile form is available by configuration. Global, US and APAC profiles are refused.
- Routing: a request from an EU tenant can only use routes tagged EU. A violation is a hard error. Tenants marked sovereign only reach routes tagged sovereign, and none exist yet, so they get an error. A non-EU route needs the tenant's stored opt-in and the development switch.
- A request without a tenant gets the strictest residency rule.
- Not run live: contract tests run the real SDK (URL, signing, body, response and error mapping) against fixtures built from the API reference, not recorded from the service.
- Whether batch processing is available on this route is not verified.
