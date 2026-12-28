# ADR-013: Authentication, SSO, SCIM, authorization

## Status

Accepted, amended

## Context

Business customers need OIDC or SAML single sign-on, SCIM provisioning, MFA and roles. The API needs credentials for integrations and, later, OAuth for agents that use the MCP server.

## Decision

- Zitadel (open source, self-hosted or EU cloud) as the identity provider: tenant organisations, OIDC, SAML federation, passkeys and MFA, SCIM, OAuth for MCP clients.
- Authorization: roles with per-event scopes, enforced in the API by a policy module and again by RLS for the tenant boundary. Cedar-style policy-as-code was the first idea.
- API keys: tenant scoped, hashed, with scopes and expiry.

Alternatives considered: Keycloak, Auth0 or WorkOS, Ory.

## Consequences

- An identity component must be operated, with backups. Changing it later is expensive.

## As built

- Authentication goes through an `AuthProvider` interface. Roles and event scopes are memberships in Core, not identity-provider roles. See ADR-025.
- Zitadel OIDC is the company login (`ZitadelOidcProvider`, JWT checked against the issuer's JWKS). Notes and the threat model: `docs/identity-zitadel.md`.
- Booth staff and invited members sign in with a Core-issued e-mail link, an invite link or the event's join QR. Core issues opaque `lfs_` session tokens bound to the phone. See ADR-025.
- TOTP for owners and admins who sign in by e-mail link, not skippable, with recovery codes and lockout after repeated wrong codes.
- Authorization is a typed role × action table in `packages/policy`, not Cedar. See ADR-024.
- API keys (`lfk_` prefix) are hashed, scoped and can expire. Integrations can exchange a key for a short-lived OAuth 2.1 client-credentials token (`lfat_` prefix, one hour, scope narrowing, revocation checked per request). There is no dynamic client registration and no refresh token.
- Not built: SAML, SCIM, OAuth for MCP.
