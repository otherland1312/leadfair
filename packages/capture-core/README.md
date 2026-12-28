# @leadfair/capture-core

The logic of the phone app without the phone (SPEC-01). Platform-free: no React Native, no Expo, no `node:`
imports outside `src/testing/`. The Expo app passes its PowerSync database in; the tests pass `node:sqlite`.
This keeps the offline behaviour testable on any machine.

| Module | What |
|---|---|
| `schema.ts`, `localdb.ts` | the local replica schema and the database seam (the subset of the PowerSync API the app uses) |
| `repo.ts` | the lead repository: every change is one local transaction that updates the row and queues per-field patches |
| `upload.ts` | queued local writes -> `POST /api/sync/mutations`, with retry and refusal handling |
| `status.ts`, `parked.ts` | what the user sees about sync: a status per lead, the offline banner, refused leads kept retryable |
| `device.ts` | device id, the hybrid logical clock and the server clock offset, kept across restarts |
| `capture.ts`, `scan.ts`, `ocr-fields.ts`, `geometry.ts` | the card capture and quick-scan flows after the shutter |
| `notes.ts`, `handover.ts`, `help.ts` | note entries, hand-over to a colleague, help requests from the booth |
| `i18n.ts` | the app's strings (German, English) |
| `testing/` | `MemoryServer` (the server's batch rules in memory) and a `node:sqlite` database for tests |

Dependencies are platform-free only: `@leadfair/domain`, `@leadfair/sync-core`, `@leadfair/questionnaire-engine` and
`@leadfair/badge-decode`.

## Example

```ts
import { LeadRepo, openDevice } from "@leadfair/capture-core";
import { SqliteLocalDb } from "./src/testing/sqlite.ts"; // the app passes its PowerSyncDatabase instead

const db = new SqliteLocalDb();
const random = (n: number) => crypto.getRandomValues(new Uint8Array(n));
const device = await openDevice(db, { clock: { now: () => Date.now() }, random });
const repo = new LeadRepo(device);
const id = await repo.create({ eventId, source: "card", capturedBy: userId, contact: { lastName: "Muster" } });
// the row is readable at once, offline; its per-field patches wait in the upload queue
```

## Tests

`node --test 'src/**/*.test.ts'`. `crop-fixtures.test.ts` also compiles the Java card detector of the Android app
and runs it on the labelled fixture cards; it needs a JDK 17 or newer (`JAVA_HOME` or `PATH`).
