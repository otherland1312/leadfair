# SPEC-14: Workflow and agent engine

## Purpose

Tenant-authored automations (enrich, score, follow-up, react to bounces) with triggers on events, schedules, inbound webhooks and API calls, and agent steps with a review gate for external effects.

## Interfaces

Planned: versioned workflow definitions as JSON graphs, run and cancel endpoints, inbound webhooks with signatures, a node SDK, sandboxed custom code.

## Data owned

Planned: workflows, immutable versions, runs, steps and agent traces.

## Behaviour and rules

Planned: a durable interpreter (ADR-005), side-effecting nodes pause at the review gate (SPEC-15), bounded agent loops with allowlisted tools, budgets enforced by the LLM gateway.

## Requirements

REQ-F-054, REQ-F-083, REQ-F-084, REQ-F-085, REQ-F-086, REQ-F-117, REQ-NF-041 (payload codec), REQ-NF-061, REQ-NF-067, REQ-NF-075

## Status

Not built.

## Code

None.
