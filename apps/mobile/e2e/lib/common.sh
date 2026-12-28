# Shared setup of the device-test runners (Maestro on an Android emulator). Source it from a runner:
#   source "<path to>/apps/mobile/e2e/lib/common.sh"
#
# Environment (all optional except ANDROID_SERIAL):
#   ANDROID_SERIAL  the device to test on, as `adb devices` lists it (required). The runs clear the app's data, switch
#                   airplane mode and may set the clock, so only emulators are accepted unless ALLOW_PHYSICAL=1.
#   API_PORT        port of the device backend on this host (default 8891, see e2e/lib/backend.sh)
#   API             the API as this host reaches it (default http://localhost:$API_PORT)
#   MAESTRO         the Maestro binary (default: maestro on PATH)
#   ANDROID_ENV     a file to source for the Android SDK paths (default ~/Android/env.sh, read if it exists)
#   E2E_OUT         where the JUnit files go (default: results/ next to the runner; git-ignored)
#   DB_CONTAINER    the Postgres container for the runners that read the database (default leadfair-db-1)
E2E_LIB=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
MOBILE=$(cd "$E2E_LIB/../.." && pwd)
ROOT=$(cd "$MOBILE/../.." && pwd)
FIXTURES="$MOBILE/modules/card-capture/fixtures"
APP_ID=app.leadfair.capture
# the fixture build reads its frames from the app's own external files dir (no storage permission needed)
EN1_DIR=/sdcard/Android/data/$APP_ID/files/en1

ANDROID_ENV=${ANDROID_ENV:-$HOME/Android/env.sh}
# shellcheck disable=SC1090
if [ -f "$ANDROID_ENV" ]; then source "$ANDROID_ENV"; fi
MAESTRO=${MAESTRO:-maestro}
API_PORT=${API_PORT:-8891}
API=${API:-http://localhost:$API_PORT}
DB_CONTAINER=${DB_CONTAINER:-${LEADFAIR_DB_CONTAINER:-leadfair-db-1}}

: "${ANDROID_SERIAL:?set ANDROID_SERIAL to the emulator to test on (see adb devices)}"
case "$ANDROID_SERIAL" in
  emulator-*) ;;
  *) [ "${ALLOW_PHYSICAL:-0}" = 1 ] || { echo "refusing $ANDROID_SERIAL: not an emulator (set ALLOW_PHYSICAL=1 to test on a phone)"; exit 2; } ;;
esac
export ANDROID_SERIAL

# results/ next to the calling runner
e2e_out() {
  local here; here=$(cd "$(dirname "${BASH_SOURCE[1]}")" && pwd)
  OUT=${E2E_OUT:-$here/results}
  mkdir -p "$OUT"
}

# a session token of a seeded demo user (dev auth): dev_token <email>
dev_token() {
  curl -sf -X POST "$API/api/dev/login" -H 'content-type: application/json' -d "{\"email\":\"$1\",\"mfa\":true}" |
    node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).token))'
}

# a fresh booth device key of the demo workspace (the seed revokes the previous one)
seed_key() {
  (cd "$ROOT" && PORT=$API_PORT node --env-file-if-exists=.env apps/api/src/seed.ts 2>/dev/null) | grep -o 'lfk_[A-Za-z0-9_-]*' | head -1
}

# the fixture frames into the app's fixture dir: push_fixtures [dir ...] (default: every fixture set). Pushed before
# each flow because a flow that clears the app's state also deletes them.
# Directories adb creates there belong to the shell user (mode 2770), and the app cannot enter them: only top-level
# files would be readable, so every fixture under cards/ or codes/ would be missing. Open what the shell created.
push_fixtures() {
  local sets=("$@"); [ ${#sets[@]} -gt 0 ] || sets=(cards empty codes rot labels.json)
  adb shell mkdir -p $EN1_DIR
  (cd "$FIXTURES" && adb push "${sets[@]}" $EN1_DIR/ >/dev/null)
  open_fixtures
}
# call after any other adb push into the fixture dir
open_fixtures() {
  adb shell "find $EN1_DIR -user shell -type d -exec chmod 0777 {} +"
  adb shell "find $EN1_DIR -user shell -type f -exec chmod 0666 {} +"
}

# a cleared app with the camera granted
app_clear() {
  adb shell pm clear $APP_ID >/dev/null
  adb shell pm grant $APP_ID android.permission.CAMERA || true
}

network_on() { adb shell cmd connectivity airplane-mode disable >/dev/null 2>&1 || true; }

psql_db() { docker exec -i "$DB_CONTAINER" psql -U postgres "$@"; }

# After a failed flow the next one starts from a known state. Seen on emulators: a flow failed with Google Photos'
# "isn't responding" dialog or a frozen share sheet on top, and every later flow of the run failed on that screen.
# The failed flow stays red; only the following flows are protected.
flow_reset() {
  local focus
  focus=$(timeout 20 adb shell dumpsys window 2>/dev/null | grep -m1 -E "mCurrentFocus=" | sed 's/^ *//')
  echo "flow-reset after a failed flow (${focus:-no focus: system_server did not answer})"
  # another app's ANR dialog goes away with its process; our own app is restarted by the next flow's launchApp
  for p in com.google.android.apps.photos com.google.android.documentsui com.android.documentsui $APP_ID; do
    timeout 15 adb shell am force-stop "$p" >/dev/null 2>&1 || true
  done
  timeout 15 adb shell am broadcast -a android.intent.action.CLOSE_SYSTEM_DIALOGS >/dev/null 2>&1 || true
  timeout 15 adb shell input keyevent KEYCODE_HOME >/dev/null 2>&1 || true
  network_on
}
