#!/usr/bin/env bash
# Pull the analysis frames recorded on a phone (Settings > Details > 7 taps on "Device …" > Developer >
# "Record 150 analysis frames", then the camera in Card mode) and replay them through the harness.
#   pull-frames.sh <serial> [outdir]       e.g. pull-frames.sh emulator-5554 ~/leadfair-clips
# Works on release builds: the frames sit in the app-specific external dir (adb can read it, run-as is
# not needed). Afterwards: edit each clip.json (inViewMs = when the card is fully in view and held;
# "card": false for card-free scenes), then:  replay.sh clip <outdir>/clip-*
# Delete the frames on the phone from the same dev menu (they show real cards).
set -euo pipefail
serial=${1:?serial}
out=${2:-./clips}
if [ -f "${ANDROID_ENV:-$HOME/Android/env.sh}" ]; then source "${ANDROID_ENV:-$HOME/Android/env.sh}"; fi
mkdir -p "$out"
adb -s "$serial" pull /sdcard/Android/data/app.leadfair.capture/files/frames/. "$out/"
ls -d "$out"/clip-* 2>/dev/null | while read -r d; do echo "$d: $(ls "$d" | grep -c '\.jpg$') frames"; done
