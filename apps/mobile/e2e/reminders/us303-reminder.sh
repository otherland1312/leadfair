#!/usr/bin/env bash
# @relation(US-303-AC2, scope=file)
# On an emulator: both reminder flows with a controlled emulator clock.
#   DEVICE_KEY=lfk_… ANDROID_SERIAL=emulator-5556 us303-reminder.sh [out-dir]
# Needs a rootable emulator image (adb root, an emulator only); restores automatic time at the end.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
: "${DEVICE_KEY:?}"
ALLOW_PHYSICAL=0 source "$here/../lib/common.sh"
OUT=${1:-$here/results}; mkdir -p "$OUT"
serial=$ANDROID_SERIAL
A="adb -s $serial"
$A root >/dev/null; sleep 2; $A wait-for-device
restore() { $A shell settings put global auto_time 1 >/dev/null; $A shell "date $(date +%m%d%H%M%Y.%S)" >/dev/null; }
trap restore EXIT
$A shell settings put global auto_time 0
$A shell pm clear $APP_ID >/dev/null
$A shell pm grant $APP_ID android.permission.CAMERA
$A shell "date $(date +%m%d)1157$(date +%Y).30" >/dev/null
status=0
"$MAESTRO" --device "$serial" test -e DEVICE_KEY="$DEVICE_KEY" -e API="$API" --format junit --output "$OUT/us303-reminder-time.xml" "$here/flows/us303-reminder-time.yaml" > "$OUT/us303-reminder-time.log" 2>&1 || status=1
$A shell am force-stop $APP_ID
# the phone's next day, 09:00 (its own time zone)
$A shell "date $(date -d tomorrow +%m%d)0900$(date -d tomorrow +%Y).00" >/dev/null
"$MAESTRO" --device "$serial" test -e DEVICE_KEY="$DEVICE_KEY" -e API="$API" --format junit --output "$OUT/us303-reminder-morning.xml" "$here/flows/us303-reminder-morning.yaml" > "$OUT/us303-reminder-morning.log" 2>&1 || status=1
exit $status
