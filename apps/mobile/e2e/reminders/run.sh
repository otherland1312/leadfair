#!/usr/bin/env bash
# @relation(US-205, US-206, US-207, US-211, US-213, US-218, US-219, US-222, US-303, US-331, scope=file)
# Booth-day device tests: the lead list, type-in, no-scan, ratings, the unfinished sheet, the CRM verdict and the
# reminders on an emulator with the
# fixture build. The two reminder flows run last with a controlled emulator clock (us303-reminder.sh).
#   run.sh [flow ...]    default: all flows in flows/ (not _*.yaml); JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it (e2e/lib/build-android.sh en1).
# Env: see e2e/lib/common.sh. LEADFAIR_DB: the backend's database, where the runner tombstones the demo tenant's leads
# between flows (default: the database of DATABASE_OWNER_URL).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
cd "$ROOT"
DB=${LEADFAIR_DB:-}
STATE=${TMPDIR:-/tmp}/leadfair-e2e-reminders; mkdir -p "$STATE"
# a clean booth day: tombstone the demo tenant's leads (a test database only), then a fresh booth key
clean_day() { DB=$DB node --env-file-if-exists=.env --input-type=module -e '
  import pg from "pg";
  const url = process.env.DATABASE_OWNER_URL;
  const c = new pg.Client({ connectionString: process.env.DB ? url.replace(/\/[^/]*$/, "/" + process.env.DB) : url }); await c.connect();
  await c.query("select set_config($1, $2, false)", ["app.tenant_id", "00000000-0000-4000-8000-00000000d3e0"]);
  const r = await c.query("update lead set deleted_at = now() where tenant_id = $1 and deleted_at is null", ["00000000-0000-4000-8000-00000000d3e0"]);
  console.log("tombstoned", r.rowCount); await c.end();'; }
clean_day
# the app first (killed, data cleared), then the tombstones: an app still running from the previous flow uploads its
# pending capture after a tombstone otherwise (us222's card then made "2 leads need answers")
fresh_day() { app_clear; clean_day; }
# one booth key per environment: re-seed (which revokes the previous key) only when the stored key no longer works
KEY=$(cat $STATE/key 2>/dev/null || true)
if [ -z "$KEY" ] || ! curl -sf "$API/api/config" -H "authorization: Bearer $KEY" >/dev/null; then
  KEY=$(seed_key)
  echo "$KEY" > $STATE/key
fi
adb shell pm clear $APP_ID >/dev/null
# a read-only emulator image may boot without network: an airplane-mode toggle brings it up
adb shell cmd connectivity airplane-mode enable || true; sleep 2; network_on
adb shell pm grant $APP_ID android.permission.CAMERA
flows=("$@")
# us331 first: it needs a day without leads
# us303-reminder-*: only with their controlled emulator clock (us303-reminder.sh, after the others)
all=0; [ ${#flows[@]} -eq 0 ] && all=1 && flows=("$HERE/flows/us331-verdict.yaml" $(ls "$HERE"/flows/us*.yaml | grep -v -e us331 -e us303-reminder))
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  # a flow that clears the app (the rating flows) re-syncs the day and checks its own row in the list: without a
  # clean day the rows the flows before it left push that row below the fold
  if grep -q "clearState: true" "$f"; then fresh_day; fi
  push_fixtures
  network_on
  (cd "$HERE" && "$MAESTRO" --device "$ANDROID_SERIAL" test -e DEVICE_KEY="$KEY" -e API="$API" --format junit --output "$OUT/$name.xml" "$f") || { status=1; flow_reset; }
done
if [ $all = 1 ]; then
  # the reminder counts every unfinished conversation of the day: the flows above left theirs ("10 leads need
  # answers"); the reminder flows expect exactly their own one (us303-reminder.sh clears the app, which re-syncs)
  fresh_day
  push_fixtures
  DEVICE_KEY="$KEY" API="$API" ANDROID_SERIAL="$ANDROID_SERIAL" bash "$HERE/us303-reminder.sh" "$OUT" || status=1
fi
exit $status
