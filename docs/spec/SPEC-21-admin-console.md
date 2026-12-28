# SPEC-21: Admin console

## Purpose

Workspace administration (members and roles, licences, retention, API keys, webhooks, audit, branding) and, later, an internal operations console (tenant directory, plan overrides, time-boxed support access, feature flags).

## Interfaces

Workspace administration is part of the console (SPEC-04): team, devices, billing, privacy, branding, webhooks, key accounts and Teams pages.

## Data owned

Workspace settings, branding assets (`brand_asset`), member photos.

## Behaviour and rules

- Admin actions need the matching policy action and, for owner and admin work, MFA.
- Customer logos are sanitised on upload (SVG allowlist, PNG checks) and served content-addressed per tenant.
- Member photos are never public. Lists use signed short-lived URLs.

## Requirements

REQ-F-097 (UI), REQ-F-110, REQ-F-111, REQ-NF-044

## Status

Partly built. Workspace administration is built. The internal operations console, support access grants, feature flags, SSO and SCIM setup are not built.

## Code

`apps/console/src/pages/`, `apps/api/src/branding/`, `apps/api/src/photos/`
