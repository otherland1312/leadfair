# @leadfair/badge-decode

Decodes what the camera reads from a QR code or a trade-show badge. Pure and offline, so it runs on the phone
right after a scan and on the server for imports.

| Payload | Result |
|---|---|
| vCard 2.1 / 3.0 / 4.0, MeCard | `{ kind: "vcard" \| "mecard", fields }`: contact fields |
| matches an admin pattern | `{ kind: "badge_id", id, provider }`: an id the badge provider resolves later |
| URL | `{ kind: "url", url }` |
| a single token | `{ kind: "badge_id", id }` |
| empty or free text | `{ kind: "empty" }` |

Admin patterns are regular expressions an event admin enters ("no code"). `unsafePatternReason` refuses
constructs with catastrophic backtracking at save time, and patterns only ever see the first 512 characters of
a payload. The server additionally runs them with a time limit (`decodeBadgeGuarded` in `@leadfair/badge`).

```ts
import { decodeBadge } from "@leadfair/badge-decode";

decodeBadge("HM27|A-778812|VIS", [{ regex: String.raw`HM27\|([A-Z]-\d+)\|\w+`, provider: "pretix" }]);
// { kind: "badge_id", id: "A-778812", provider: "pretix", raw: "HM27|A-778812|VIS" }
```

Other exports: `parseQr` (vCard and MeCard only), `compilePatterns`, `displayName`, `MAX_PATTERN_INPUT`.

## Tests

`node --test 'src/**/*.test.ts'` runs the decoder conformance set.
