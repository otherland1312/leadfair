#!/usr/bin/env bash
# @relation(US-124, scope=file)
# Customer-logo device test: the logo on the phone (lead list header, visitor screen, offline cache), once
# per test logo (wide 6:1, tall 1:2), on an emulator with the fixture build.
#   run.sh [wide] [tall]        JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it. Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
export API
cd "$ROOT"
EVENT=$(node --env-file-if-exists=.env apps/mobile/e2e/conversation/seed.mjs | sed -n 's/^EVENT=//p')
status=0
logos=("$@")
[ ${#logos[@]} -eq 0 ] && logos=(wide tall)
for logo in "${logos[@]}"; do
  node apps/mobile/e2e/branding/logo.mjs "$logo"
  network_on
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e EVENT="$EVENT" -e LOGO="$logo" --format junit --output "$OUT/us124-$logo.xml" "$HERE/us124-customer-logo.yaml" || status=1
done
network_on
exit $status
