# ADR-037: External services are tested through record and replay seams

## Status

Accepted

## Context

CI must be deterministic and must not need credentials for LLM providers, CRMs, payment or mail services. At the same time the code must be exercised against realistic request and response shapes.

## Decision

- LLM: the gateway records responses keyed by a hash of task, prompt version, model and canonical inputs, and replays them in CI. Any change to a prompt makes every fixture miss, and CI fails until new fixtures are recorded. The extraction evaluation (`eval/`) runs in replay mode with safety floors and a regression check against a committed baseline. Absolute accuracy targets are judged on live runs.
- CRMs: own cassettes in `packages/connector-sdk/src/testing`. Fixtures are recorded against in-repo simulators (`connectors/*/src/simulator.ts`) written from the vendors' API references. The same contract suite runs in replay, record and live mode (`CRM_CONTRACT_MODE`). Cassettes never contain secrets.
- Payments: requests are recorded against stripe-mock, which validates each request against Stripe's OpenAPI description, and replayed in CI.
- Mail: Mailpit in development and integration tests.
- Each seam has a live mode that is run by hand when credentials exist.

## Consequences

- Fixtures recorded against simulators are only as good as the simulators. Live sandbox runs for HubSpot and Salesforce, a live Bedrock call and a Stripe test-account run are still to be done.
- A prompt change always comes with new recordings in the same change.
