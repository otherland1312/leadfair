# ADR-025: Auth provider interface, memberships in Core, Core-issued phone sessions

## Status

Accepted

## Context

ADR-013 planned Zitadel for every login, including magic links. Booth staff, temporary hostesses and colleagues joining at the stand must get from an invitation to a working capture app in about a minute, with no technical fields and no hosted login page. Phones are shared at the booth and must keep uploading after a person signs out or loses access.

## Decision

- Authentication goes through the `AuthProvider` interface (`apps/api/src/auth/providers.ts`): `ZitadelOidcProvider` for company login (JWT checked against the issuer's JWKS) and `DevAuthProvider` (HS256 development tokens, refused in production). The identity provider stays replaceable.
- Roles and event scopes are memberships stored in Core, not identity-provider roles. Tenant choice: the only active membership, or the `X-Tenant-Id` header.
- Core issues the e-mail sign-in link, the invite link, the event's join QR and the phone session itself. Sessions are opaque `lfs_` tokens, stored as a hash, bound to the phone's device id and to one workspace, and revocable on the server. Their lifetime covers the member's event window (`apps/api/src/auth/session.ts`). Console sessions are short.
- Join-QR members start as pending with a narrow scope until an event manager approves them.
- Ending access is a state, not a hard cut: a removed or expired member's session becomes upload-only (a drain principal that may only upload what was captured before the cut-off), so nothing captured at the booth is lost. A remote wipe revokes the device's sessions at once.
- On a shared phone, each person's queued uploads are sent with that person's own session (`apps/mobile/src/session/queue.ts`).

## Consequences

- Core owns security-critical code: token hashing, TOTP with recovery codes and lockout, rate limits on public auth routes, deep-link previews that never sign in by themselves. An external penetration test of the auth routes is still to be done.
- Linking a Zitadel identity to an e-mail-link identity is not built. SAML and SCIM are not built.
