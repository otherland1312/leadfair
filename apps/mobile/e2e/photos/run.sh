#!/usr/bin/env bash
# @relation(US-125, scope=file)
# Profile-photo device test on an emulator with the fixture build. Seeds a fresh event and a colleague's
# photo, puts one picture into the emulator's gallery, clears the app.
#   run.sh [flow.yaml ...]      JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it. Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE/us125-photo.yaml")
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  SEED=$(cd "$ROOT" && API=$API node --env-file-if-exists=.env apps/mobile/e2e/conversation/seed.mjs)
  EVENT=$(sed -n 's/^EVENT=//p' <<<"$SEED")
  IMG=$(mktemp --suffix=.png)
  PH=$(cd "$ROOT" && API=$API OUT=$IMG node --env-file-if-exists=.env "$HERE/seed-photos.mjs")
  JONAS_ID=$(sed -n 's/^JONAS_ID=//p' <<<"$PH")
  echo "$name: $EVENT (Jonas $JONAS_ID)"
  adb shell rm -f /sdcard/Pictures/us125-*.png
  adb push "$IMG" /sdcard/Pictures/us125-me.png >/dev/null && rm -f "$IMG"
  adb shell content call --method scan_volume --uri content://media --arg external_primary >/dev/null 2>&1 || true
  adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/us125-me.png >/dev/null 2>&1 || true
  app_clear
  network_on
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e EVENT="$EVENT" -e JONAS_ID="$JONAS_ID" --format junit --output "$OUT/$name.xml" "$f" || status=1
  network_on
done
exit $status
