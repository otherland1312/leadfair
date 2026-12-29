# Changes

All notable changes for users and operators, newest first. Versions follow [Semantic Versioning](https://semver.org).

## [0.1.0] - 2026-12-29

First public release.

- Phone app (Expo, Android): scan badges, QR vCards and business cards. The app finds the card's edges, crops it,
  reads the text on the device and captures by itself when the card is sharp. It works offline and syncs by itself.
- Conversations: one deduplicated person can have several conversations, each with questionnaire answers, intention,
  rating, contact type, owner, a running notes log and follow-up. Colleagues see a minimal team view and can hand a
  conversation over.
- Consent: spoken or ticked consent at the booth in the visitor's language, then double opt-in by e-mail from the
  customer's own sending domain. Marketing mail stays blocked until the visitor confirms.
- Card reading: an LLM gateway with an EU route, a fast model with escalation to a stronger one, a review hold for
  unsure cards and an evaluation with recorded answers that runs in CI.
- CRM: HubSpot and Salesforce over OAuth, field mapping with a dry-run, matching against existing records with a
  human review queue for unsure matches, idempotent writes that fill only empty fields by default, and an error queue.
- Web console: event setup checklist, questionnaire builder, badge sources, CRM connection and mapping, lead grid and
  lead page, review queues, exports (CSV, Excel, vCard), reports, branding with the customer's logo, team management.
- Public REST API `/v1` (OpenAPI 3.1) with API keys, OAuth client credentials and signed webhooks with retries.
- Privacy: data subject access and erasure, retention, a tamper-evident audit log, per-person statistics off by default.
- Self-hosted edition without a licence gate. Billing (Stripe), seats and event passes only in the hosted edition.
- Requirements, user stories, decisions, architecture decisions and component specs in the repository, with trace
  and story gates in CI.

### Known limits

- Card reading on the held-out set `heldout-v3`: normalised micro-F1 0.959 (95% interval 0.934–0.980) passes the
  floor of 0.95 and misses the target of 0.97. Part A (20 cards) scores 0.943, below the floor. Hallucinated-field
  rate 0.004 (part B 0.008), within the maximum of 0.01. Only synthetic cards were measured.
