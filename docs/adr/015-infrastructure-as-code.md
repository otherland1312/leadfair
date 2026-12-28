# ADR-015: Infrastructure as code

## Status

Proposed, not built

## Decision

OpenTofu (Terraform compatible, MPL). Modules per environment. Remote state with locking. Policy checks in CI.

Alternatives considered: Pulumi, AWS CDK (AWS only).

## Consequences

HCL is a second configuration language.

## As built

No infrastructure code exists. The first environment needs at least a reproducible virtual machine setup (compose file plus scripts). OpenTofu modules come with a cloud deployment. The CI image job has a deploy step that is a placeholder.
