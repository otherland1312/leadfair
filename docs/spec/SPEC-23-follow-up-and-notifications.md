# SPEC-23: Follow-up and notifications

## Purpose

Follow-up e-mail to visitors who agreed to it, double opt-in, AI-drafted follow-up mails the owner sends from their own mailbox, and notifications to staff.

## Interfaces

- `MailProvider` (`apps/api/src/mail/provider.ts`): an SMTP relay adapter (STARTTLS required, host allow-list) for an EU mail service, a stub that refuses to send when nothing is configured, a loopback SMTP provider for development (Mailpit) and an in-memory provider for tests.
- Sending domains per workspace with a platform-held DKIM key and DNS checks (`apps/api/src/mail/domains.ts`).
- Double opt-in pages `/doi/...` (GET shows, POST confirms) and one-click unsubscribe `/u/...` (RFC 8058).
- Bounce and complaint events from the mail service.
- Follow-up drafts: `apps/api/src/drafts/` (LLM through the gateway, EU route).
- Staff notifications through booth signals (ADR-034): phone push, Teams cards, e-mail.

## Data owned

`email_message`, `mail_ref`, `suppression`, `consent_record` and `consent_history` (double opt-in state), sending domains, follow-up templates, `followup_draft`.

## Behaviour and rules

- A follow-up needs booth consent recorded at capture, a confirmed double opt-in to the current address, no suppression, and a sending workspace that passes the abuse gate (paid licence, minimum age, verified domain). Caps per recipient and per workspace.
- Templates are plain text with a fixed set of placeholders. No template code runs.
- Every mail has an unsubscribe link and header. An unsubscribe withdraws consent and adds a suppression.
- Provider errors are stored without the address.
- AI drafts state only facts from staff-authored fields and the conversation record. A deterministic scan and a verifier drop unsupported sentences. Without confirmed consent only a reply to the visitor's own request is drafted. Drafts are marked as AI drafts. leadfair never sends them.

## Requirements

REQ-F-042 (delivery), REQ-F-050, REQ-F-051, REQ-F-052, REQ-F-053, REQ-F-104, REQ-F-105

## Status

Partly built. No production mail account is configured, so mail only reaches Mailpit in development. The signature check of the mail service's notifications is not built. HTML templates, CC and BCC are not built.

## Code

`apps/api/src/mail/`, `apps/api/src/followup/`, `apps/api/src/drafts/`, `apps/api/src/signals/`, `apps/api/src/push/`, `apps/api/src/teams/`
