# @leadfair/connector-salesforce

Pushes leadfair leads into Salesforce (REST API). Server only.

- **Modes:** Lead, or Contact + Account. Composite API for the create chain (Account, Contact, Task in one
  all-or-nothing call), sObject Collections for batches.
- **Auth:** OAuth 2.0 web-server flow with PKCE, refresh on 401. Login hosts: `login.salesforce.com`,
  `test.salesforce.com` (sandboxes) or the org's My Domain (`*.my.salesforce.com`). Every other host is refused,
  for the login URL and for the instance URL of each token answer.
- **Duplicates:** leadfair's scored matching first. Salesforce duplicate-rule answers (`DUPLICATES_DETECTED`) are
  scored too and end as a link or a review item, never as a blind bypass.
- **Idempotency:** upsert by the external-id field `Leadfair_Id__c` when the org has it; otherwise the sync journal
  finds records again by match keys and the Task by its marker.
- **Custom fields** an admin can add for the conversation: `Leadfair_Id__c`, `Leadfair_Rating__c`,
  `Leadfair_Contact_Type__c`, `Leadfair_Intention__c`. The default mapping uses them when the org has them.

## Public API

| Export | What |
|---|---|
| `salesforce` | `ConnectorDefinition` for the connector registry (includes the login-host check) |
| `SalesforceConnector` | the `CrmConnector` |
| `salesforceOAuth(app, options)` | the OAuth flow |
| `assertSalesforceHost(url)` | the host allowlist; returns the normalised origin or throws |
| `SALESFORCE_TEMPLATES`, `SALESFORCE_LIMITS` | default mappings (`lead`, `contact_account`) and rate-limit policy |
| `./simulator` | `SalesforceSimulator`, an in-memory model of the API for tests |

```ts
import { registerConnector } from "@leadfair/connector-sdk";
import { salesforce } from "@leadfair/connector-salesforce";

registerConnector(salesforce);
const flow = salesforce.oauth!(app, { loginUrl: salesforce.loginUrl!.check("https://acme.my.salesforce.com") });
```

## Tests

`node --test 'src/**/*.test.ts'` runs offline against recorded cassettes and the simulator. See
[connectors/README.md](../README.md) for the contract suite and the live sandbox run.
