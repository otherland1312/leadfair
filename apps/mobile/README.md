# LeadFair phone app

The booth app: scan badges, QR vCards and business cards, keep the conversation (questions, notes, rating, consent)
and sync it to the LeadFair server. It works offline: every capture is stored at once in an encrypted local database
(SQLCipher, key in the Android keystore) and uploads when the phone has a connection.

Built with Expo (React Native) and Expo Router. The card camera is a native module of its own
([`modules/card-capture`](modules/card-capture)): CameraX analysis, edge detection, auto-capture, crop and on-device
text recognition.

**Platform status: Android.** `app.json` declares an iOS bundle id, and `modules/card-capture/ios` has a Swift module,
but the iOS app has never been built or tested. Treat iOS as not supported.

## Run it on the Android emulator

You need the repository set up as in [docs/development.md](../../docs/development.md) (Node, pnpm, Postgres, the API
running with `pnpm dev:api`), plus the Android SDK, a JDK 17 and an Android emulator (an x86_64 Google APIs image).

```bash
pnpm install
cd apps/mobile
npx expo run:android   # first time: builds and installs the development client on the running emulator
npx expo start         # later: Metro only; the development client loads the app from it
```

Expo Go does not work: the app needs native code that Expo Go does not have (SQLCipher through op-sqlite, the card
camera module). After a change to native code or to `app.json`, run `npx expo run:android` again.

The emulator reaches your computer as `10.0.2.2`. A development build without `EXPO_PUBLIC_API_URL` talks to the
local API at `http://10.0.2.2:8787` (`PORT` in `.env`). The sign-in screen of a development build has a developer
section (tap the version line seven times): sign in with the booth device key that `pnpm db:seed` prints, or with
a dev e-mail such as the seeded `owner@demo.test`.

## Point the app at your server

The server address is fixed at build time:

```bash
EXPO_PUBLIC_API_URL=https://leads.example.com npx expo run:android --variant release
```

A release build without `EXPO_PUBLIC_API_URL` shows "This app has no server address" on the sign-in screen and
does not call any server. Release builds allow HTTPS only; plain HTTP is allowed only in the fixture build below.

Sign-in links (invite, join QR, e-mail link) open the app through the `leadfair://` scheme. To open them as verified
Android App Links instead, set `APP_LINK_HOST` (the public host name of your API) when you build, and set
`ANDROID_CERT_SHA256` on the server to the SHA-256 fingerprint of your signing certificate: the API then serves
`/.well-known/assetlinks.json` for it.

## Build flags

| Variable | When | Effect |
|---|---|---|
| `EXPO_PUBLIC_API_URL` | build | The LeadFair API, for example `https://leads.example.com`. Required for a release build. |
| `APP_LINK_HOST` | build | Host name for verified App Links (`https://<host>/i/…`, `/j/…`, `/l/…`). Optional. |
| `EXPO_PUBLIC_DEV_SIGNIN=1` | build | Shows the developer sign-in (dev e-mail, device key, server) in a release build. Never for a store build. |
| `EXPO_PUBLIC_EN1=1`, `LEADFAIR_EN1=1`, `-PleadfairEn1=true` | build | The fixture build for device tests: fixture images instead of camera frames, status lines on the camera screen, plain HTTP to the emulator host. All three are set together by `e2e/lib/build-android.sh en1`. |
| `EXPO_PUBLIC_E2E=1` | build | Development builds for device tests: hides the LogBox warnings that would cover taps. |

The version is `expo.version` in [`app.json`](app.json). The app reads it from there at runtime (sign-in screen,
device status sent to the server), so a release changes only that line.

## Release build

Local, with your own signing key:

```bash
cd apps/mobile
EXPO_PUBLIC_API_URL=https://leads.example.com npx expo prebuild --platform android
cd android && ./gradlew bundleRelease   # app/build/outputs/bundle/release/app-release.aab
```

`expo prebuild` generates the `android/` project (git-ignored). Its release build is signed with the debug key until
you configure your own keystore in `android/app/build.gradle`
([Android docs](https://developer.android.com/studio/publish/app-signing)).

With EAS Build, [`eas.json`](eas.json) has three profiles: `development` (development client, APK), `preview` (release
APK for testers) and `production` (app bundle for Google Play). Set `EXPO_PUBLIC_API_URL` as an EAS environment
variable of the profile. The repository's CI does not run EAS; it builds with Gradle as above.

`e2e/lib/build-android.sh store` builds a store-like release and checks that it contains no fixture source, no
fixture flag, no layout probe and no plain-HTTP permission.

## Tests

```bash
pnpm --filter @leadfair/mobile typecheck
pnpm --filter @leadfair/mobile test        # unit tests of the platform-free logic (node --test)
pnpm --filter @leadfair/mobile bundle:check  # Metro bundle for Android
```

Device tests (Maestro on an emulator) are described in [`e2e/README.md`](e2e/README.md).

## Folder layout

| Path | Content |
|---|---|
| `app/` | Screens (Expo Router): sign-in, camera, lead list, conversation, settings |
| `src/` | App code: session and sync (`session/`, `powersync/`), conversations, consent, reminders, push, theme, i18n (EN and DE) |
| `src/components/` | Design-system components; `gallery/` renders them with react-native-web for screenshots (`pnpm design:gallery`) |
| `modules/card-capture/` | Native card camera module (Android: Kotlin/Java; iOS: not built) and its test fixtures |
| `modules/capture-ui/` | Camera-screen parts in TypeScript: capture flow hook, stack, controls, fixture source |
| `plugins/` | Expo config plugins |
| `e2e/` | Device tests (Maestro) and their scripts |

Comments cite requirement IDs: `US-nnn` (user stories), `REQ-…`, `XG-…` (experience goals) and decisions `Dnn`, all in
[docs/requirements](../../docs/requirements).
