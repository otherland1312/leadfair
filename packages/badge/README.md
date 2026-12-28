# @leadfair/badge

The server side of badge scanning (SPEC-13). Server only.

A scanned badge id becomes a contact through a `BadgeProvider`:

| Provider | Source |
|---|---|
| `PretixProvider` | [pretix](https://pretix.eu) order positions, by pseudonymization id or ticket secret |
| `HttpLookupProvider` | any JSON API, with configured field paths |
| `FakeBadgeProvider` | deterministic test data |

- Every lookup goes through `@leadfair/egress` (SSRF guard). A provider secret is a reference (`secret:<name>`),
  never inline, and is sent only to the host it was stored for.
- Provider answers are sanitised (`sanitizeFields`): no nested JSON, control characters, bogus e-mails or
  `javascript:` URLs reach a lead.
- `decodeBadgeGuarded` runs the admin patterns of `@leadfair/badge-decode` in a `node:vm` context with a time
  limit. All of `@leadfair/badge-decode` is re-exported.

```ts
import { createProvider, BadgeProviderConfig } from "@leadfair/badge";

const cfg = BadgeProviderConfig.parse(eventBadgeConfig);
const provider = createProvider(cfg.provider, secrets, { fetch });
const result = await provider.resolve("MQLJKW8VU3");
```

## Tests

`node --test 'src/**/*.test.ts'`: the provider contract suite runs against the fake and against pretix with
recorded fixtures.
