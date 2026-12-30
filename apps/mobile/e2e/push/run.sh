#!/usr/bin/env bash
# @relation(US-249-AC6, US-249-AC7, US-210-AC2, US-229-AC4, US-249, US-210, US-229, scope=file)
# Push device tests on an emulator. Needs the device backend
# (e2e/lib/backend.sh) and the dev client with Metro (EXPO_PUBLIC_API_URL=http://10.0.2.2:$API_PORT): the push
# injection link exists in dev builds only. Per flow: a fresh seed (seed-push.mjs), a cleared app, notifications allowed.
#   run.sh [flow.yaml ...]      JUnit -> results/
# Env: see e2e/lib/common.sh; METRO_PORT (default 8181), LEADFAIR_DB (the backend's database, for display names).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
METRO=${METRO_PORT:-8181}
DB=${LEADFAIR_DB:-leadfair_e2e}
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE/US-249-settings.yaml" "$HERE/US-249-tap.yaml" "$HERE/US-249-replay.yaml" "$HERE/US-210-offline.yaml" "$HERE/US-210-possible.yaml" "$HERE/US-229-owner-line.yaml" "$HERE/US-229-owner-card.yaml")
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  # display names as people set them ("Nadine", never "Booth" from booth@demo.test)
  psql_db -d "$DB" -qc "update app_user set display_name = 'Nadine Kraft' where email = 'booth@demo.test'; update app_user set display_name = 'Jonas Weber' where email = 'jonas.weber@demo.test'" >/dev/null || true
  SEED=$(cd "$ROOT" && API=$API node --env-file-if-exists=.env "$HERE/seed-push.mjs")
  psql_db -d "$DB" -qc "update app_user set display_name = 'Nadine Kraft' where email = 'booth@demo.test'; update app_user set display_name = 'Jonas Weber' where email = 'jonas.weber@demo.test'" >/dev/null || true
  v() { sed -n "s/^$1=//p" <<<"$SEED"; }
  BOOTH_TOKEN=$(curl -s -X POST "$API/api/dev/login" -H 'content-type: application/json' -d '{"email":"booth@demo.test"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).token')
  echo "$name: $(v EVENT)"
  app_clear
  adb shell pm grant $APP_ID android.permission.POST_NOTIFICATIONS || true
  network_on
  adb reverse tcp:$METRO tcp:$METRO >/dev/null
  # the dev client loads the bundle from this worktree's Metro
  adb shell am start -a android.intent.action.VIEW -d "leadfair://expo-development-client/?url=http%3A%2F%2F127.0.0.1%3A$METRO" $APP_ID >/dev/null
  sleep 25
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e EVENT="$(v EVENT)" -e EVENT_ID="$(v EVENT_ID)" -e API="$API" \
    -e JONAS_TOKEN="$(v JONAS_TOKEN)" -e JONAS_ID="$(v JONAS_ID)" -e BOOTH_ID="$(v BOOTH_ID)" -e BOOTH_TOKEN="$BOOTH_TOKEN" \
    -e KEYCONV="$(v KEYCONV)" -e JCONV="$(v JCONV)" -e MCONV="$(v MCONV)" -e PCONV="$(v PCONV)" \
    --format junit --output "$OUT/$name.xml" "$f" || status=1
  shade=$(adb shell dumpsys notification --noredact)
  case "$name" in
    US-249-tap)
      grep -q "Foreground check" <<<"$shade" && { echo "  foreground push was presented (must be suppressed)"; status=1; } || echo "  foreground push suppressed"
      # the opened help push is not posted again by the live sync
      grep -q "needs help" <<<"$shade" && { echo "  help notification shown again after it was opened"; status=1; } || echo "  one notification per item" ;;
    US-249-settings) grep -q "mentioned you" <<<"$shade" && { echo "  muted mention still notified"; status=1; } || echo "  muted mention: no OS notification" ;;
    US-249-replay) grep -q "Left behind" <<<"$shade" && { echo "  previous person's notification left in the shade"; status=1; } || echo "  shade cleared at sign-out" ;;
  esac
done
exit $status
