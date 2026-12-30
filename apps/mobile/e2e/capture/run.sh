#!/usr/bin/env bash
# @relation(US-133, scope=file)
# Capture device tests: fixture frames through the real native pipeline (badges, QR codes, cards, desk mode, import,
# share, undo, wipe) on an emulator with the fixture build installed.
#   run.sh [flow ...]        default: every flows/us*.yaml; JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it (e2e/lib/build-android.sh en1).
# Env: see e2e/lib/common.sh. At the end it writes the shutter-to-toast timings (XG-SM-5) to results/xg-sm-5.md.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
KEY=$(seed_key)
OWNER=$(dev_token owner@demo.test)
EVENT=$(curl -sf "$API/api/events" -H "authorization: Bearer $OWNER" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.events??j)[0].id)})')
# the dev "fake" badge provider resolves badge IDs to names
curl -sf -X PUT "$API/api/events/$EVENT/badge-provider" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d '{"provider":{"provider":"fake"}}' >/dev/null
# the seed revoked the previous key: start from a clean app (fresh sign-in with the new key)
app_clear
network_on   # an aborted offline flow may have left airplane mode on
flows=("$@")
# order matters: the throughput run stores all 40 codes (later code flows would see duplicates) and
# clears the app state, so both run last
if [ ${#flows[@]} -eq 0 ]; then
  flows=($(ls "$HERE"/flows/us*.yaml | grep -v -e us133 -e throughput -e us401) "$HERE/flows/us201-throughput.yaml" "$HERE/flows/us133-coachmark.yaml" "$HERE/flows/us401-erasure-card.yaml")
fi
adb logcat -c
# stream the JS log during the run (the ring buffer is too small to read it at the end)
adb logcat -v raw ReactNativeJS:I '*:S' > "$OUT/logcat.txt" &
LOGCAT=$!
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  push_fixtures
  network_on
  # a flow may need device setup Maestro cannot do (share intents from another app): <flow>.pre.sh
  pre="${f%.yaml}.pre.sh"
  if [ -x "$pre" ]; then "$pre"; fi
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e DEVICE_KEY="$KEY" -e API="$API" --format junit --output "$OUT/$name.xml" "$f" || { status=1; flow_reset; }
done
kill $LOGCAT 2>/dev/null || true
grep -o 'LEADFAIR_INS .*' "$OUT/logcat.txt" > "$OUT/ins.log" || true
node "$HERE/ins-report.ts" "$OUT/ins.log" > "$OUT/xg-sm-5.md" || true
cat "$OUT/xg-sm-5.md"
exit $status
