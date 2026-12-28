# SPEC-19: MCP server (agent interface)

## Purpose

First-class access for customer AI agents to leads, events, review items and CRM pushes through the Model Context Protocol.

## Interfaces

Planned: remote MCP over Streamable HTTP at `/mcp`, OAuth 2.1 with tenant- and scope-bound tokens, tools generated from the same Zod schemas as `/v1` (search and read leads, create and update leads, add notes, review items, CRM push preview and request).

## Data owned

None. Calls the same command handlers as the API.

## Behaviour and rules

Planned: agent writes are tagged with the agent actor and the user they act for. External effects go through the review queue unless the tenant grants otherwise. Rate limits are shared with the API key.

## Requirements

REQ-F-082, REQ-NF-061, REQ-NF-067, REQ-NF-075

## Status

Not built. The parity rule (ADR-036) keeps every console action available as an API operation, which an MCP server can wrap.

## Code

None.
