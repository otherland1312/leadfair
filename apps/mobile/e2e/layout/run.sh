#!/usr/bin/env bash
# Layout invariants on an emulator: one command for a device run or a background job (pnpm layout:device).
#   apps/mobile/e2e/layout/run.sh [--themes light,dark] [--langs en] [--out dir]
# Needs the fixture build (it carries the layout probe) and the device backend (e2e/lib/backend.sh). Seeds a fresh
# event (conversation/seed.mjs) and runs the tour per theme x language. Env: see e2e/lib/common.sh.
# Output: junit-layout-device.xml in the repo root, report and crops in apps/mobile/e2e/layout/results/.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/../lib/common.sh"
root=$ROOT
curl -sf "$API/api/health" >/dev/null || { echo "API $API not up: apps/mobile/e2e/lib/backend.sh start"; exit 2; }
seed=$(cd "$root" && API=$API node --env-file-if-exists=.env apps/mobile/e2e/conversation/seed.mjs)
event=$(sed -n 's/^EVENT=//p' <<<"$seed")
echo "event: $event"
cd "$root"
exec node tools/layout/run.ts --serial "$ANDROID_SERIAL" -e "EVENT=$event" "$@"
