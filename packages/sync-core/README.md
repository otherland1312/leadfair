# @leadfair/sync-core

The offline sync contract between the phone app and the server (SPEC-05, ADR-003). Platform-free: it runs on the
device and on the server, so both sides apply exactly the same rules.

- **Hybrid logical clocks** (`HlcSource`, `compareHlc`): a total order of edits across devices, robust to skewed
  device clocks (a bounded server offset, refusal of timestamps too far in the future).
- **Mutations** (`Mutation`, `MutationBatch`): a device sends per-field patches with the HLC of each field.
- **Per-field merge** (`applyPatches` with an `EntitySpec` such as `LEAD_SPEC`): last writer wins per field by
  HLC, maps merge per key, sets only grow, some fields are create-only; lost writes are reported, not hidden.
- **Device tables** (`DEVICE_TABLES`, `TOKEN_CLAIMS`): the columns the phone's local database holds and the
  claims of the sync token, so the server's sync rules and the app's schema cannot drift apart.
- **Server batch rules** (`applyBatchCore`, `applyLeadMutation`) shared by the API and the chaos harness.

## Public API

See `src/index.ts`. The main entry points are `HlcSource` and `compareHlc` (hlc.ts), `Mutation` and `uuidv7`
(mutation.ts), `applyPatches` (merge.ts), `LEAD_SPEC` and the lead status machine (lead.ts), the device tables
(contract.ts), the note-entry rules (notes.ts) and the batch rules (server.ts).

```ts
import { HlcSource, compareHlc } from "@leadfair/sync-core";

const clock = new HlcSource("device-1");
const a = clock.now();
const b = clock.now();
compareHlc(a, b) < 0; // true: a happened before b
```

## Tests

`node --test 'src/**/*.test.ts'` includes property tests (fast-check): any delivery order of concurrent writes converges to the same state.
