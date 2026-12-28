# SPEC-28: Mailbox signature capture

## Purpose

Read e-mail signatures from mailboxes the tenant connects and propose contact updates and new contacts as suggestions only.

## Interfaces

Planned: OAuth mailbox connection (Microsoft Graph, delegated read) or IMAP, a scheduled scan, output as review items of type contact suggestion.

## Data owned

Planned: mailbox integrations and signature candidates (message id hash, parsed fields, plausibility score). Mail bodies are not stored.

## Behaviour and rules

Planned: signature block detection, extraction with the SPEC-08 schema, a plausibility check (sender domain equals signature domain), dedupe through SPEC-11.

## Requirements

REQ-F-087

## Status

Not built.

## Code

None.
