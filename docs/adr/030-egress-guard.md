# ADR-030: All outbound HTTP to customer-supplied targets goes through one egress guard

## Status

Accepted

## Context

The server calls URLs that tenants configure: webhook endpoints, badge-provider lookups, CRM hosts. Each is a server-side request forgery risk (cloud metadata, internal services, DNS rebinding) and a resource risk (slow or huge responses).

## Decision

`packages/egress` is the only way to make such calls. It:

- allows https only (http only when an operator allows it for development, refused in production),
- refuses credentials in the URL and supports host and port allow-lists,
- resolves DNS first and refuses the request unless every resolved address is public (loopback, private, CGNAT, link-local including metadata addresses, ULA, multicast, documentation, reserved, mapped and tunnelled forms are refused),
- pins the connection to the checked address, so DNS cannot change between check and connect,
- never follows redirects,
- applies one total deadline (DNS, connect, TLS, request, body) and a response body cap.

Webhook targets in production are limited to ports 443 and 8443. CRM hosts are additionally checked against each vendor's allowed host patterns (for example Salesforce instance URLs).

## Consequences

- Error details stay in the server log. Callers and delivery logs get a generic reason, so the guard cannot be used to probe the network.
- Tests and local development allow private targets only through explicit, production-refused switches.
