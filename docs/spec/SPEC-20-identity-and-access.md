# SPEC-20: Identity and access

## Purpose

Sign-in, sessions, roles, MFA, device management and API keys.

## Interfaces

- `AuthProvider` implementations (ADR-025): Zitadel OIDC for company login, a development provider, Core e-mail links and sessions.
- `/api/auth/link`, `/api/auth/link/redeem`, `/api/auth/invites`, `/api/auth/invite/redeem`, `/api/auth/join-codes`, `/api/auth/join/redeem`, `/api/auth/preview`, `/api/auth/session`, `/api/auth/session/refresh`, `/api/auth/sign-out`, `/api/auth/mfa/enrol`, `/api/auth/mfa/verify`, member approval and MFA reset.
- `/api/members`, `/api/devices/overview`, `/api/devices/:id/status` (remote wipe).
- Landing pages `/i/`, `/j/`, `/l/` that open the app, and `/.well-known/assetlinks.json` for Android App Links.

## Data owned

`app_user`, `membership` (role, event scopes, access end, pending), `auth_session`, invites, join codes, `user_mfa`, `api_key`, devices, offboarding records.

## Behaviour and rules

- Roles and actions: ADR-024. Sessions: ADR-025.
- Invites are personal, usable a few times (lost phone) and expire. Booth roles invited to an event get access until shortly after the event ends.
- Join QR: one active code per event, short-lived, capped uses, pending until approved.
- Owners and admins who sign in by e-mail link must enrol TOTP. Wrong codes lock the factor with growing delays. Recovery codes exist.
- A deep link never signs in or switches the person by itself. The app shows who and which workspace, then signs in on one tap.
- Ending access drains: the session becomes upload-only, then the app signs out.
- Public auth routes are rate limited per kind and address.

## Requirements

REQ-F-001, REQ-F-097, REQ-F-098, REQ-F-099, REQ-F-124, REQ-F-130, REQ-NF-045

## Status

Partly built. Not built: SAML, SCIM, passkeys through Core, linking a company login to an e-mail-link identity, OAuth for MCP.

## Code

`apps/api/src/auth/`, `apps/api/src/devices/`, `packages/policy/`, `apps/mobile/src/session/`, `docs/identity-zitadel.md`, `tools/zitadel/`, `tests/identity/`
