# CRM connectors

LeadFair writes leads to HubSpot and Salesforce. Both connectors use the same SDK (`packages/connector-sdk`) and are
tested against in-repo simulators, with chaos runs that inject timeouts, rate limits and lost responses.

- How a connector works and how to add one: [connectors/README.md](../connectors/README.md)
- How the push stays idempotent: [ADR-029](adr/029-crm-push-step-journal.md) and [SPEC-12](spec/SPEC-12-crm-connectors.md)
- How matching against existing records works: [ADR-011](adr/011-entity-resolution.md)
- How to connect a CRM on your server: [self-hosting.md](self-hosting.md#connect-hubspot-and-salesforce)
