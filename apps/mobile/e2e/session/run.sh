#!/usr/bin/env bash
# @relation(US-121, US-122, US-242, US-411, US-413, scope=file)
# Session device tests: invite link, join QR, offline sign-in reason, sign-out guard, removed member, remote wipe
#  on an emulator with the fixture build. Each flow gets fresh invite links
# of the seeded demo workspace.
#   run.sh [flow ...]     default: the flows below in order; JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it (e2e/lib/build-android.sh en1).
# Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
OWNER=$(dev_token owner@demo.test)
EVENT=$(curl -sf "$API/api/events" -H "authorization: Bearer $OWNER" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.events??j).find(e=>e.name==="Demo Expo 2027").id)})')
invite() {
  local email="${1:-staff-$(date +%s%N | tail -c 9)@agency.example}"
  curl -sf -X POST "$API/api/auth/invites" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d "{\"invitees\":[{\"email\":\"$email\"}],\"role\":\"booth_staff\",\"eventId\":\"$EVENT\"}" >/dev/null
  curl -sf "$API/api/dev/last-link?email=$email" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).link.split("/i/")[1].split("?")[0]))'
}
join() {
  curl -sf -X POST "$API/api/auth/join-codes" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d "{\"eventId\":\"$EVENT\"}" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).url.split("/j/")[1]))'
}
adb shell pm grant $APP_ID android.permission.CAMERA || true
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE/us122-invite.yaml" "$HERE/us122-reason.yaml" "$HERE/us242-guard.yaml" "$HERE/us122-offline.yaml" "$HERE/us121-join.yaml" "$HERE/us413-removed.yaml" "$HERE/us411-wipe.yaml")
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  network_on
  push_fixtures
  t0=$(date +%s%N)
  EMAIL="staff-$(date +%s%N | tail -c 9)@agency.example"
  if [ "$name" = us413-removed ] || [ "$name" = us411-wipe ]; then INV1=$(invite "$EMAIL"); else INV1=$(invite); fi
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e INVITE="$INV1" -e EMAIL="$EMAIL" -e OWNER="$OWNER" -e API_HOST="$API" -e INVITE2="$(invite)" -e INVITE3="$(invite)" -e JOIN="$(join)" --format junit --output "$OUT/$name.xml" "$f" || { status=1; flow_reset; }
  echo "$name $(( ($(date +%s%N) - t0) / 1000000 )) ms" | tee -a "$OUT/timing.txt"
done
network_on
exit $status
