# CRM connectors

A connector moves a captured lead into one CRM. leadfair ships two:

| Package | CRM | Auth | Modes |
|---|---|---|---|
| [`@leadfair/connector-hubspot`](hubspot/) | HubSpot CRM v3/v4 API | OAuth app, or a private-app token | Contact + Company |
| [`@leadfair/connector-salesforce`](salesforce/) | Salesforce REST API | OAuth web-server flow with PKCE | Lead, or Contact + Account |

The connectors are thin. Matching, the complement-only merge, the review queue and the idempotent step journal live
once in [`@leadfair/connector-sdk`](../packages/connector-sdk/). A connector only translates between the SDK's
neutral calls (`describe`, `search`, `create`, `update`, `createActivity`, ...) and one vendor API.

## How a push works

1. The SDK maps the lead with the tenant's mapping document (default: the connector's template).
2. It searches the CRM for candidates (external id first, then e-mail, name and company) and scores them.
3. A clear match is linked and only empty CRM fields are filled. A close match goes to human review.
   No match creates a record. The CRM is never merged and non-empty values are never overwritten.
4. Every write is a journal step: begun before the call, committed after it. When a response is lost, the next
   attempt finds the record it created instead of creating a second one.

## Add a CRM

1. **Create the package** `connectors/<crm>/` with a `package.json` named `@leadfair/connector-<crm>` that depends on
   `@leadfair/connector-sdk` and `@leadfair/domain`. Copy the layout of `hubspot/src/`:

   | File | Content |
   |---|---|
   | `templates.ts` | API hosts, OAuth scopes, default mapping templates (`MappingDocInput`), `RateLimitPolicy` |
   | `format.ts` | error classification (`classify`), rate-limit headers, the response shapes you read |
   | `connector.ts` | a class that implements `CrmConnector` |
   | `oauth.ts` | an `OAuthFlow` (authorize URL, code exchange, refresh, revoke) |
   | `definition.ts` | the `ConnectorDefinition` for the registry |
   | `simulator.ts` | an in-memory model of the vendor API, built on `SimulatorBase` |

2. **Implement `CrmConnector`** (`packages/connector-sdk/src/types.ts`). The required methods are `describe`,
   `search`, `get`, `create`, `update`, `parentField`, `createActivity`, `findActivity`, `archive` and `limits`.
   Everything else (batches, notes, deals, owners, account recognition) is optional: the sync skips what a
   connector does not have. Do all HTTP through `HttpClient` from the SDK. It refreshes the token once on a 401,
   honours `Retry-After`, never repeats a POST that may have been processed, and masks every credential in
   error text. Declare the response shape per call: `http.request<MyAnswer>(...)`.

3. **Export a definition** and register it in the server:

   ```ts
   import type { ConnectorDefinition } from "@leadfair/connector-sdk";

   export const pipedrive: ConnectorDefinition = {
     kind: "pipedrive",
     displayName: "Pipedrive",
     templates: { person_org: PIPEDRIVE_TEMPLATE },
     defaultMode: "person_org",
     limits: PIPEDRIVE_LIMITS,
     create: (ctx) => new PipedriveConnector({ tokens: ctx.tokens, fetch: ctx.fetch, limiter: ctx.limiter }),
     oauth: (app, ctx) => pipedriveOAuth(app, { fetch: ctx.fetch }),
   };
   ```

   ```ts
   // apps/api: at start-up
   import { registerConnector } from "@leadfair/connector-sdk";
   registerConnector(pipedrive);
   ```

   The CRM kind must also be listed in `CrmKind` (`packages/domain/src/crm.ts`), because integrations and
   mappings are stored with it.

4. **Write a simulator** that models the parts of the vendor API you call: status codes, error bodies, rate-limit
   headers, search lag, duplicate rules. Extend `SimulatorBase` from `@leadfair/connector-sdk/simulator` to get
   fault injection (503, 429, connection reset, lost response) for free.

5. **Run the shared contract suite.** It holds the cases every connector must pass: create, link, complement
   only, duplicates, lost responses, rate limits, token refresh.

   ```ts
   // connectors/<crm>/src/contract.test.ts
   import { runContractSuite } from "@leadfair/connector-sdk/testing";
   runContractSuite({ name: "pipedrive", fixturesDir: ..., liveEnv: ["PIPEDRIVE_SANDBOX_TOKEN"],
     template: PIPEDRIVE_TEMPLATE, simulator: () => ..., connect: async (env) => ... });
   ```

   ```sh
   CRM_CONTRACT_MODE=record node --test src/contract.test.ts   # record cassettes from the simulator
   node --test 'src/**/*.test.ts'                               # replay (default, offline)
   ```

## What the tests prove, and what they do not

The recorded cassettes in `*/fixtures/` come from the in-repo simulators (`"source": "simulator"`). They show
that the connectors behave correctly against a model of each API, including faults. They do not show a run
against a real HubSpot portal or Salesforce org. To run the suite against a vendor sandbox:

```sh
CRM_CONTRACT_MODE=live HUBSPOT_SANDBOX_TOKEN=... node --test connectors/hubspot/src/contract.test.ts
```

The Salesforce live run needs the sandbox variables listed in `salesforce/src/contract.test.ts`.

## Security notes

- Salesforce: tokens and the operator's client secret go only to `login.salesforce.com`, `test.salesforce.com` or a
  My Domain (`*.my.salesforce.com`). The instance URL of every token answer is checked against the same list.
- `HttpClient` refuses an absolute request URL outside the origin of its base, so a pagination link in a response
  cannot send the bearer token to another host.
- Cassettes store `client_secret`, `code` and all tokens as `redacted-*`.
