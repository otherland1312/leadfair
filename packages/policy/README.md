# @leadfair/policy

Who may do what inside a tenant (SPEC-20, ADR-013, REQ-F-097). Pure and dependency-free, so the API, the console
and the tests share one definition. Row-level security in Postgres enforces the tenant boundary underneath; this
package decides role x action x event scope inside a tenant.

- **Roles:** `owner`, `admin`, `event_manager`, `booth_staff`, `expert`, `reviewer`, `viewer`, and `integration`
  for API keys.
- **Actions:** `event.read`, `lead.capture`, `lead.export`, `review.decide`, ... (`ACTIONS`). Event-scoped actions
  also need the event in the subject's scope.
- **MFA:** `owner` and `admin` must have MFA for every action.

```ts
import { can } from "@leadfair/policy";

const staff = { kind: "user", role: "booth_staff", mfa: false, eventScopes: ["ev-1"] } as const;
const d = can(staff, "lead.capture", { eventId: "ev-1" });
if (!d.allow) throw new Error(d.reason); // "role" | "mfa_required" | "event_scope" | "key_scope"
```

Other helpers: `visibleEvents`, `readsOwnLeadsOnly`, `canHandOver`, `canAppendNote`, `canEditNote`, `actionsOf`.

## Tests

`node --test 'src/**/*.test.ts'`
