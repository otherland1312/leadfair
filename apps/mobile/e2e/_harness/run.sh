#!/usr/bin/env bash
# Run Maestro flows and write JUnit for the story gate.
#   apps/mobile/e2e/_harness/run.sh [--lab] [flow-or-dir ...]     default: every flow under apps/mobile/e2e
# Env: API (default http://10.0.2.2:8891, the device backend), DEVICE_KEY (required; `pnpm db:seed` prints one), MAESTRO (default: maestro).
# Output: <repo>/junit-device.xml (emulator, level e2e-device) or with --lab <repo>/junit-device-lab.xml (level device-lab).
# Then: pnpm gate:stories   (picks up every junit-*.xml in the repo root)
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../../../.." && pwd)"
out="$root/junit-device.xml"
if [[ "${1:-}" == "--lab" ]]; then out="$root/junit-device-lab.xml"; shift; fi
: "${DEVICE_KEY:?set DEVICE_KEY (pnpm db:seed prints a booth device key)}"
API="${API:-http://10.0.2.2:8891}"
flows=("$@")
if [[ ${#flows[@]} -eq 0 ]]; then
  # every flow outside _harness (helpers) and lab (reference-phone runs, --lab)
  mapfile -t flows < <(find "$root/apps/mobile/e2e" -name '*.yaml' -not -path '*/_harness/*' -not -path '*/_frames/*' -not -path '*/lab/*' | sort)
fi
"${MAESTRO:-maestro}" test --format junit --output "$out" -e API="$API" -e DEVICE_KEY="$DEVICE_KEY" "${flows[@]}"
echo "JUnit: $out"
