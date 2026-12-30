#!/usr/bin/env bash
# @relation(US-221, US-415, scope=file)
# Integration device tests: question rules and the event switch on an emulator with the fixture build.
#   DEVICE_KEY=lfk_… run.sh [flow.yaml ...]       default: every US-*.yaml here; JUnit -> results/
# API is the address the app types in (default http://10.0.2.2:$API_PORT, the host seen from the emulator); HOST_API
# the same API as this host reaches it, for the setup a flow needs (<flow>.pre.sh). Env: see e2e/lib/common.sh.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
: "${DEVICE_KEY:?set DEVICE_KEY (pnpm db:seed prints a booth device key)}"
API_PORT=${API_PORT:-8891}
API=${API:-http://10.0.2.2:$API_PORT}
source "$here/../lib/common.sh"
HOST_API=${HOST_API:-http://localhost:$API_PORT}
e2e_out
flows=("$@")
[ ${#flows[@]} -gt 0 ] || flows=("$here"/US-*.yaml)
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  # setup a flow needs from the backend (e.g. 's second event): <flow>.pre.sh, against the host's address of the API
  pre="${f%.yaml}.pre.sh"; [ -f "$pre" ] && { API="$HOST_API" bash "$pre" || status=1; }
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e DEVICE_KEY="$DEVICE_KEY" -e API="$API" -e HOST_API="$HOST_API" -e RUN="$(date +%s)" \
    --format junit --output "$OUT/$name.xml" "$f" || { status=1; flow_reset; }
done
exit $status
