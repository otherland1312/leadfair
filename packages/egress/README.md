# @leadfair/egress

Outbound HTTP to URLs that customers or admins enter (webhooks, badge-provider lookups, Microsoft Teams
workflows), safe against server-side request forgery. Server only (`node:dns`, `node:https`).

- HTTPS only (HTTP only when the operator allows it for development), no credentials in the URL, optional host and
  port allowlists.
- DNS is resolved first and **every** resolved address must be public. Refused: loopback, private (RFC 1918),
  CGNAT, link-local and cloud metadata (169.254.169.254, fd00:ec2::254), ULA, multicast, documentation,
  benchmarking and reserved ranges, IPv4-mapped and -compatible, NAT64, 6to4 and Teredo addresses (the embedded
  IPv4 address is checked too).
- The connection is pinned to the checked address, so DNS rebinding between check and connect does not work.
- Redirects are never followed. One deadline covers DNS, connect, TLS, request and body; the body is capped.

| Export | What |
|---|---|
| `egressFetch(policy)` | a `fetch`-like function with all checks |
| `checkUrl`, `resolvePublic`, `isBlockedAddress` | the checks on their own |
| `EgressRefused`, `EgressTimeout` | errors |
| `./workflows` | `checkWorkflowsUrl`: Microsoft Teams / Power Automate workflow URLs only |

```ts
import { egressFetch } from "@leadfair/egress";

const fetchSafe = egressFetch({ allowPorts: [443, 8443], timeoutMs: 8000 });
const res = await fetchSafe(customerUrl, { method: "POST", body: JSON.stringify(event) });
```

## Tests

`node --test 'src/**/*.test.ts'` includes property tests (fast-check) over address encodings.
