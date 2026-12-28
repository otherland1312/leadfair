# ADR-002: Client platform: native mobile with Expo

## Status

Accepted, amended

## Context

Booth capture needs a camera with fast scanning, large offline storage, background upload and, later, NFC and a locked kiosk mode. iOS and Android are both targets.

## Decision

Expo (React Native, new architecture) for iOS, iPadOS and Android. Native modules for the camera, on-device text recognition, NFC and on-device speech. The office uses a responsive web console. Laptop capture runs in the console, online only.

Alternatives considered: a PWA (no Web NFC on iOS, storage eviction, weak background sync), Flutter (second language), native Swift and Kotlin (twice the effort).

## Consequences

- App-store review is in the release path.
- Kiosk mode would use the operating system's lock modes, not a separate app.

## As built

- Expo SDK 58. Android is built and tested. iOS is not built.
- Card capture is an own local Expo module, `apps/mobile/modules/card-capture`, not vision-camera. It uses a CameraX preview and analyser, a pure-Java quad detector (`core/`), crop and perspective correction with the platform `Matrix` and `Canvas` (no OpenCV), a capture tracker for auto-capture, and bundled ML Kit text recognition and barcode scanning that work offline. vision-camera would have added several native dependencies and code generation per frame plugin, and it offers no documented way to feed test frames through the same path.
- The system document scanner is the "Adjust crop" fallback.
- The iOS side of the module (AVFoundation and Vision) exists in `ios/` but is not compiled.
- A debug-only fixture frame source feeds test images through the same analysis code as camera frames. It is compiled only into special test builds. A store build check fails if the fixture class or cleartext HTTP is present.
- Card files on the phone are encrypted with a non-exportable Android Keystore key and deleted once attached to the lead. Sign-out and remote wipe remove the files and the key.
- NFC and kiosk mode are not built. Release builds are local APKs. EAS Build and store delivery are not set up.
