# @leadfair/connector-sdk

The CRM-neutral core of the lead push. Every CRM connector implements one interface, and the hard parts live here
once: entity resolution, the complement-only merge, the review decision and the idempotent step journal.
Server only (the sync uses `node:crypto`).

## Public API

| Export | What |
|---|---|
| `CrmConnector` (types.ts) | the interface a connector implements: `describe`, `search`, `get`, `create`, `update`, activities; optional batches, notes, deals, owners, account recognition |
| `ConnectorDefinition`, `registerConnector`, `getConnector`, `listConnectors`, `ConnectorRegistry` | the connector registry: one definition per CRM kind (templates, limits, OAuth, login-host check, deep links) |
| `syncLead`, `syncMany`, `syncAccount`, `planLead`, `executeLead` | the push: plan (map, search, score, decide) then execute (organization, person, activity, notes, deals) |
| `StepJournal`, `MemoryJournal` | the journal contract; the server stores it in Postgres |
| `CanonicalLead`, `mapLead` | the CRM-neutral lead, and lead -> CRM payload through a tenant's mapping document |
| `er` (namespace), `scorePerson`, `scoreOrg`, `band` | entity resolution: normalisers (e-mail, phone, company, postcode), phonetic keys, scores and bands |
| `HttpClient`, `createdId`, `tokenAnswer` | HTTP for connectors: token refresh on 401, rate limiting, `Retry-After`, no blind retry of a POST, secrets masked in errors, same-origin check for absolute URLs |
| `RateLimiter`, `MemoryRateLimiter`, `RateLimitPolicy` | token-bucket rate limiting per integration (the server keeps the buckets in Postgres) |
| `ConnectorError`, `MappingError` | errors with `retryable`, `ambiguous`, `rateLimited` and the CRM's own code |
| `FakeCrm` | an in-memory, schema-configurable CRM for tests and the demo mode |
| `./testing` | `runContractSuite` (the cases every connector must pass), cassette record/replay |
| `./simulator` | `SimulatorBase`: a base for vendor API simulators with fault injection |

## Example

```ts
import { FakeCrm, FAKE_TEMPLATE, MemoryJournal, syncLead } from "@leadfair/connector-sdk";
import { canonicalLead } from "@leadfair/connector-sdk/testing";
import { MappingDoc } from "@leadfair/domain";

const lead = canonicalLead("seed", new Date().toISOString(), 1); // a synthetic CanonicalLead
const outcome = await syncLead(
  { connector: new FakeCrm(), journal: new MemoryJournal(), mapping: MappingDoc.parse(FAKE_TEMPLATE) },
  { key: lead.id, lead },
);
// outcome.status is "synced" (with person, organization and activity refs) or "review" (with the candidates)
```

## Rules the sync keeps

- The CRM is never merged and a non-empty CRM value is never overwritten (complement only).
- A close match stops the push before any write and goes to human review.
- A write is begun in the journal before the call and committed after it. A lost answer is never repeated
  blindly: the next attempt finds the record first.

To add a CRM, see [connectors/README.md](../../connectors/README.md).

## Tests

`node --test 'src/**/*.test.ts'` (offline). Property tests and chaos runs live in the connector packages.
