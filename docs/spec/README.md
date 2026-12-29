# Specifications

One file per part of the product (a container, a component or a concern across several of them, in the words of
[architecture.sdoc](../requirements/architecture.sdoc)): purpose, interfaces, data owned, behaviour and rules, the requirements it serves, its build status and where the code lives. The code is the source of truth. When a spec and the code disagree, fix the spec. Architecture decisions are in [`../adr/`](../adr/README.md).

Requirement ids (REQ-F-nnn, REQ-NF-nnn) refer to the requirements registry in `requirements/`.

| ID | Title | Status |
|---|---|---|
| [SPEC-01](SPEC-01-mobile-capture-app.md) | Mobile capture app | Partly built |
| [SPEC-02](SPEC-02-on-device-capture-pipeline.md) | On-device capture pipeline | Partly built |
| [SPEC-03](SPEC-03-kiosk-mode.md) | Kiosk mode | Not built |
| [SPEC-04](SPEC-04-web-console.md) | Web console (dashboard) | Partly built |
| [SPEC-05](SPEC-05-sync-service.md) | Sync service and conflict resolution | Built |
| [SPEC-06](SPEC-06-core-domain-api.md) | Core domain API (tenants, events, teams, leads) | Built |
| [SPEC-07](SPEC-07-questionnaire-engine.md) | Questionnaire engine | Partly built |
| [SPEC-08](SPEC-08-ai-extraction-pipeline.md) | AI extraction pipeline (card to fields) | Built |
| [SPEC-09](SPEC-09-voice-to-fields.md) | Voice to fields | Not built |
| [SPEC-10](SPEC-10-enrichment-and-scoring.md) | Enrichment and lead scoring | Partly built |
| [SPEC-11](SPEC-11-entity-resolution.md) | Entity resolution and dedupe | Built |
| [SPEC-12](SPEC-12-crm-connectors.md) | CRM connector framework and adapters | Built |
| [SPEC-13](SPEC-13-badge-provider-adapters.md) | Badge-provider adapter layer | Partly built |
| [SPEC-14](SPEC-14-workflow-agent-engine.md) | Workflow and agent engine | Not built |
| [SPEC-15](SPEC-15-human-review-queue.md) | Human review queue | Partly built |
| [SPEC-16](SPEC-16-audit-log.md) | Audit log | Partly built |
| [SPEC-17](SPEC-17-public-rest-api.md) | Public REST API | Built |
| [SPEC-18](SPEC-18-outbound-webhooks.md) | Outbound webhooks | Built |
| [SPEC-19](SPEC-19-mcp-server.md) | MCP server (agent interface) | Not built |
| [SPEC-20](SPEC-20-identity-and-access.md) | Identity and access | Partly built |
| [SPEC-21](SPEC-21-admin-console.md) | Admin console | Partly built |
| [SPEC-22](SPEC-22-metering-and-licensing.md) | Metering and licensing | Partly built |
| [SPEC-23](SPEC-23-follow-up-and-notifications.md) | Follow-up and notifications | Partly built |
| [SPEC-24](SPEC-24-consent-retention-dsar.md) | Consent, retention and data-subject rights | Built |
| [SPEC-25](SPEC-25-analytics-and-reporting.md) | Analytics and reporting | Partly built |
| [SPEC-26](SPEC-26-llm-gateway.md) | LLM gateway | Partly built |
| [SPEC-27](SPEC-27-platform.md) | Platform: infrastructure, observability, CI/CD, tenancy guardrails | Partly built |
| [SPEC-28](SPEC-28-mailbox-signature-capture.md) | Mailbox signature capture | Not built |

## Adding or changing a spec

Keep the number of an existing spec. A new component gets the next free number, a file `SPEC-NN-short-slug.md` whose first line is exactly `# SPEC-NN: Title`, and a row in this table. If code or tests cite the new id, add it to `requirements/ids.json`.

Experience goals for both apps (how using leadfair must feel, ids `XG-*`): [experience-goals.md](experience-goals.md).
