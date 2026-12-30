#!/usr/bin/env bash
# @relation(US-208, US-209, US-210a, US-216, US-209-AC2, scope=file)
# Conversation device tests: colleague hints, return visits, the team view, on an
# emulator with the fixture build. Every flow starts from a fresh event with a colleague's conversations (made through
# the API, as a second phone would) and a cleared app, so flows never see each other's captures.
#   run.sh [flow ...]     default: the flows below in order; JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it (e2e/lib/build-android.sh en1).
# Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE/flows/us216-team.yaml" "$HERE/flows/us208-hint.yaml" "$HERE/flows/us208-offline.yaml" "$HERE/flows/us209-return.yaml" "$HERE/flows/us209-samep.yaml" "$HERE/flows/review-match.yaml")
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  SAMEP=0; [ "$name" = us209-samep ] && SAMEP=1   # the linked card scan only for its own flow
  SEED=$(cd "$ROOT" && SAMEP=$SAMEP API=$API node --env-file-if-exists=.env "$HERE/seed.mjs")
  EVENT=$(echo "$SEED" | sed -n 's/^EVENT=//p')
  echo "$name: $EVENT"
  app_clear
  push_fixtures codes labels.json; adb push "$HERE/fixtures/role-erika.jpg" $EN1_DIR/codes/ >/dev/null
  open_fixtures
  network_on
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e EVENT="$EVENT" --format junit --output "$OUT/$name.xml" "$f" || { status=1; flow_reset; }
done
network_on
exit $status
