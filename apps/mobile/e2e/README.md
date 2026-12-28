# Device tests (Maestro)

End-to-end flows of the phone app on an Android emulator, written for [Maestro](https://maestro.dev). Each feature
folder has a `run.sh` that prepares the server data the flows need, runs them one by one and writes one JUnit file per
flow to `results/` (git-ignored).

The flows run against the **fixture build**: a release build that reads fixture images instead of camera frames
(cards, badges and QR codes from `modules/card-capture/fixtures`), so card detection, cropping and text recognition run
through the real native pipeline without a camera.

## Set up once

1. An Android emulator (x86_64 Google APIs image; `adb devices` lists it as `emulator-5554` or similar), Maestro on
   your `PATH` (or `MAESTRO=/path/to/maestro`), the Android SDK and a JDK 17. If your SDK paths live in a shell file,
   point `ANDROID_ENV` at it (default `~/Android/env.sh`, read only if it exists).
2. The device backend: an API (mock LLM, dev sign-in, mail in memory) and its own PowerSync, on a database of its own:

   ```bash
   apps/mobile/e2e/lib/backend.sh setup    # once: database, sync database, PowerSync storage, demo data
   apps/mobile/e2e/lib/backend.sh start    # API on :8891, PowerSync on :8895; prints a booth device key
   ```

   It needs Postgres and the `.env` of [docs/development.md](../../../docs/development.md). `stop` stops it, `drop`
   deletes its databases. If your Postgres has no free logical-replication worker, set `FEED_PUMP=1` for `setup`.
3. The fixture build, installed on the emulator:

   ```bash
   ANDROID_SERIAL=emulator-5554 apps/mobile/e2e/lib/build-android.sh en1
   ```

   It points the app at `http://10.0.2.2:8891` (the backend as the emulator sees it). Rebuild after app changes.

## Run

```bash
export ANDROID_SERIAL=emulator-5554
apps/mobile/e2e/capture/run.sh                         # one suite
apps/mobile/e2e/capture/run.sh apps/mobile/e2e/capture/flows/us204-undo.yaml   # one flow
```

The runners clear the app's data, switch airplane mode and, for the reminder flows, set the emulator's clock. They
accept only emulators; set `ALLOW_PHYSICAL=1` to run on a phone you do not mind resetting.

| Variable | Default | Meaning |
|---|---|---|
| `ANDROID_SERIAL` | (required) | The device, as `adb devices` lists it |
| `API_PORT` / `API` | `8891` / `http://localhost:$API_PORT` | The device backend as this computer reaches it |
| `MAESTRO` | `maestro` | The Maestro binary |
| `E2E_OUT` | `results/` next to the runner | Where the JUnit files go |
| `LEADFAIR_DB` | the database of `DATABASE_OWNER_URL` | Database of the backend (runners that reset data in it) |
| `DB_CONTAINER` | `leadfair-db-1` | Postgres container, for the runners that query it |
| `ALLOW_PHYSICAL` | `0` | `1` allows a serial that is not an emulator |

## Suites

| Folder | Covers | Build |
|---|---|---|
| `smoke/` | sign-in, a manual lead in airplane mode, a quick scan (run with `_harness/run.sh`) | fixture |
| `capture/` | badges, QR vCards, cards, crop, desk mode, import, share, undo, wipe; writes `results/xg-sm-5.md` (shutter to toast times) | fixture |
| `consent/` | spoken and visitor consent, published wording, decline | fixture |
| `session/` | invite link, join QR, offline sign-in reason, sign-out guard, removed member, remote wipe | fixture |
| `signin/` | sign-in edge cases: unsent leads after the server ended a session, link offline, bad link | fixture |
| `conversation/` | colleague hints, return visits, team view | fixture |
| `reminders/` | lead list, type-in, no-scan, ratings, unfinished sheet, CRM verdict, reminders (emulator clock) | fixture |
| `integration/` | question rules, event switch | fixture |
| `team/` | hand-over, mentions, help requests, calls | fixture |
| `branding/` | customer logo | fixture |
| `photos/` | profile photos | fixture |
| `push/` | push notifications (needs a development build with Metro: the injection link exists only there) | development |
| `layout/` | layout invariants of every screen per theme and language (`pnpm layout:device`) | fixture |
| `theme/` | the shutter sits on the screen's centre line | any |
| `mixed/` | runs flows of several suites in one go, each with its suite's setup | fixture |

`lib/` has the shared shell setup (`common.sh`), the backend, the feed pump and the APK build. `_harness/` has the
Maestro helper flows (sign-in, permissions, network on/off, restart, layout check) that the flows include with
`runFlow`; helpers are never run on their own.

## Writing a flow

- One flow per group of acceptance criteria. The flow's `name:` carries the story tags it proves, and `tags:` lists
  the same ones:

  ```yaml
  appId: app.leadfair.capture
  name: "US-201/AC1 US-201/AC4 badge and visitor-phone vCard QR are captured with the name on the toast"
  tags:
    - US-201/AC1
    - US-201/AC4
  ---
  - runFlow: ../_harness/login-event.yaml
  ```

  Maestro's JUnit names a test case after `name:`, and the story gate (`pnpm gate:stories`) reads the tags from there;
  it fails a flow whose `tags:` and `name:` differ. Tag only criteria the flow checks end to end.
- Select by `id:` (the React Native `testID`); use visible text only where the text itself is the criterion.
- Wait with `extendedWaitUntil` and an explicit timeout, never with fixed sleeps.
- Every flow starts from a known state (its runner clears the app or the flow signs in fresh); it never depends on
  another flow's leftovers.
- Setup Maestro cannot do (a photo in the gallery, a second event on the server) goes into `<flow>.pre.sh` next to the
  flow; the capture and integration runners call it before the flow.

## Results and the story gate

Each runner writes `results/<flow>.xml`. `_harness/run.sh` runs any set of flows into one `junit-device.xml` in the
repository root, which `pnpm gate:stories` reads together with the committed device evidence in
`requirements/evidence/*.xml`. A self-hosted CI runs every suite nightly on its own emulators by calling the suites'
`run.sh` with `ANDROID_SERIAL`, `API_PORT` and `DEVICE_KEY` set.
