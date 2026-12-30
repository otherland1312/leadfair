#!/usr/bin/env bash
# @relation(US-241, US-246, US-247, US-248, scope=file)
# Team device tests: hand-over, mentions, help requests and calls on an emulator with
# the fixture build. Per flow: a fresh event with a colleague's conversations (conversation/seed.mjs) and the event
# team (seed-team.mjs), a cleared app, notifications allowed (the runner checks the local notifications afterwards).
#   run.sh [flow.yaml ...]      JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it. Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE/us241-handover.yaml" "$HERE/us241-receive.yaml" "$HERE/us246-mention.yaml" "$HERE/us247-help.yaml" "$HERE/us248-call.yaml")
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  SEED=$(cd "$ROOT" && API=$API node --env-file-if-exists=.env apps/mobile/e2e/conversation/seed.mjs)
  EVENT=$(sed -n 's/^EVENT=//p' <<<"$SEED"); EVENT_ID=$(sed -n 's/^EVENT_ID=//p' <<<"$SEED"); EMMA=$(sed -n 's/^MINE_CODE_07=//p' <<<"$SEED")
  TEAM=$(cd "$ROOT" && API=$API EVENT_ID=$EVENT_ID node --env-file-if-exists=.env "$HERE/seed-team.mjs")
  v() { sed -n "s/^$1=//p" <<<"$TEAM"; }
  echo "$name: $EVENT"
  app_clear
  adb shell pm grant $APP_ID android.permission.POST_NOTIFICATIONS || true
  network_on
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e EVENT="$EVENT" -e EVENT_ID="$EVENT_ID" -e EMMA="$EMMA" -e API="$API" \
    -e JONAS_TOKEN="$(v JONAS_TOKEN)" -e JONAS_ID="$(v JONAS_ID)" -e BOOTH_ID="$(v BOOTH_ID)" -e ANNA="$(v ANNA)" -e LEA="$(v LEA)" \
    --format junit --output "$OUT/$name.xml" "$f" || status=1
  # the local notification (from the live sync, no remote push) is in the notification list
  case "$name" in
    us241-receive) adb shell dumpsys notification --noredact | grep -q "handed you a conversation" && echo "  notification: hand-over shown" || { echo "  notification: hand-over MISSING"; status=1; } ;;
    us246-mention) adb shell dumpsys notification --noredact | grep -q "mentioned you" && echo "  notification: mention shown" || { echo "  notification: mention MISSING"; status=1; } ;;
    us247-help) adb shell dumpsys notification --noredact | grep -q "needs help at the booth" && echo "  notification: help shown" || { echo "  notification: help MISSING"; status=1; } ;;
  esac
done
exit $status
