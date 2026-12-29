# @leadfair/connector-hubspot

Pushes leadfair leads into HubSpot (CRM v3/v4 API). Server only.

- **Objects:** contacts and companies (associated), notes as the conversation activity, optional deals.
- **Auth:** an OAuth app (authorization code and refresh; HubSpot has no PKCE) or a private-app token.
  The app asks for `HUBSPOT_SCOPES` and, optionally, `HUBSPOT_OPTIONAL_SCOPES` (schema writes, deals).
- **Idempotency:** a unique custom property `leadfair_id` (created by `ensureSchema` when the schema-write scope is
  granted) plus HubSpot's unique e-mail. Reads by `idProperty` are consistent; the search index lags, and the
  connector tells the sync how long (`searchLagMs`).
- **Rate limits:** a token bucket of 100 requests per 10 s and 5 searches per second (the lowest tier), plus the
  daily quota from the `X-HubSpot-RateLimit-*` headers.

## Public API

| Export | What |
|---|---|
| `hubspot` | `ConnectorDefinition` for the connector registry |
| `HubSpotConnector` | the `CrmConnector`; `ensureSchema()` and `ensureConversationProperties()` set up custom properties |
| `hubspotOAuth(app, options)` | the OAuth flow |
| `HUBSPOT_TEMPLATE(S)`, `HUBSPOT_LIMITS`, `HUBSPOT_SCOPES` | default mapping, rate-limit policy, scopes |
| `./simulator` | `HubSpotSimulator`, an in-memory model of the API for tests |

```ts
import { registerConnector, StaticToken } from "@leadfair/connector-sdk";
import { hubspot, HubSpotConnector } from "@leadfair/connector-hubspot";

registerConnector(hubspot);
const crm = new HubSpotConnector({ tokens: new StaticToken(process.env.HUBSPOT_TOKEN!) });
const schema = await crm.describe(["contacts", "companies"]);
```

## Tests

`node --test 'src/**/*.test.ts'` runs offline against recorded cassettes and the simulator. See
[connectors/README.md](../README.md) for the contract suite and the live sandbox run.
