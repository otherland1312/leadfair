#!/usr/bin/env bash
# Device check: the shutter's centre is the screen's centre line (±1 px); it was off centre on a phone once.
# Run with the camera screen open:  ANDROID_SERIAL=emulator-5556 shutter-centred.sh
set -euo pipefail
adb shell uiautomator dump /sdcard/lc-ui.xml >/dev/null
xml=$(adb exec-out cat /sdcard/lc-ui.xml)
width=$(adb shell wm size | sed -E 's/.*: ([0-9]+)x.*/\1/' | tail -1 | tr -d '\r')
b=$(grep -oE 'resource-id="scan-button"[^>]*bounds="\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]"' <<<"$xml" | grep -oE '\[[0-9]+,[0-9]+\]\[[0-9]+,[0-9]+\]' | head -1)
[ -n "$b" ] || { echo "scan-button not on screen"; exit 2; }
read -r x1 _ x2 _ <<<"$(tr '[],' '   ' <<<"$b")"
centre=$(( (x1 + x2) / 2 )); mid=$(( width / 2 ))
off=$(( centre - mid ))
echo "screen ${width}px, shutter ${x1}..${x2}, centre ${centre}, offset ${off}px"
[ "${off#-}" -le 1 ] || { echo "FAIL: shutter off centre"; exit 1; }
echo "OK: shutter centred"
