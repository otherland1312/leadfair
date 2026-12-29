# @leadfair/domain

The shared vocabulary of leadfair as [zod](https://zod.dev) schemas: one definition for the API contract, the
sync payloads, the phone app and the server (ADR-001). Platform-free, no dependencies besides zod.

| Area | Schemas and types |
|---|---|
| Leads | `ContactFields`, `Lead`, `CaptureSource`, `Consent`, `Answers`, `INPUT_LIMITS` |
| Questionnaires and events | `Questionnaire`, `Question`, `Condition`, `ScoreRule`, `EventConfig` |
| CRM | `CrmKind`, `MappingDoc` (how lead fields map to CRM objects), entity-resolution thresholds |
| Conversations | person vs. conversation, rating, contact type, intention, the note log, the team view (conversation.ts) |
| Accounts | account recognition, key-account alerts and push registration (account.ts) |
| Signals | booth signals: one outbox for everything at the booth that needs a person, with pluggable channels (signal.ts) |
| Webhooks | outbound webhook envelope, event data, subscriptions and delivery log, per Standard Webhooks (webhooks.ts) |
| `./api` | request and response schemas of the public `/v1` REST API; the OpenAPI document is generated from them |

```ts
import { Lead, MappingDoc } from "@leadfair/domain";

const lead = Lead.parse(body); // throws a ZodError with the failing paths
```

## Tests

`node --test 'src/**/*.test.ts'`
