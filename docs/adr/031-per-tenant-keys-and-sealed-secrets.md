# ADR-031: Per-tenant keys and sealed secrets

## Status

Accepted

## Context

The database holds credentials (CRM OAuth tokens, badge-provider tokens, webhook secrets, DKIM keys) and sensitive blobs (card images after the CRM push, export files). A database dump or a cross-tenant bug must not reveal them in clear text. The plan named a cloud secrets manager and KMS.

## Decision

- Envelope encryption with one data key per tenant. `tenant_key` stores the key wrapped by a key-management interface (`Kms`). The `Keyring` (`apps/api/src/crm/secrets.ts`) unwraps and caches it briefly.
- Sealed values use AES-256-GCM. The additional authenticated data binds each value to its tenant, its purpose and its row id, so a value copied to another row or tenant does not decrypt.
- Badge-provider and other tenant secrets live in `tenant_secret`, with a key derived per tenant (HKDF) from the server secret, and each secret bound to one host. The API is write-only: values are never returned.
- `LocalKms` is the development and test implementation, refused in production.

## Consequences

- Rotation and a real KMS adapter (for example AWS KMS with encryption context) are still to be built. Production use needs them.
- Some keys (DKIM signing keys, TOTP secrets) are sealed with keys derived from the server hash secret and should move into the tenant keyring.
