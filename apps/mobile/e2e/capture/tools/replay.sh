#!/usr/bin/env bash
# Replay harness (host JDK 17+, no Gradle/Android): the earlier auto-capture (before) vs CaptureTracker (after).
#   replay.sh synth                  synthetic hand-held sequences from the fixture build's tuning fixtures
#   replay.sh heldout                report only, the held-out scenes (never tune on these)
#   replay.sh clip <dir> [<dir>...]  recorded analysis frames (pull-frames.sh) or clip-to-frames.sh output
# Extra flags: --fps 15  -v (per sequence)  --set minCutoff=1.5 (any CaptureTracker.Params field)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
MOD=$(cd "$HERE/../../../modules/card-capture" && pwd)
J=${JAVA_HOME:-$(ls -d ~/opt/jdk-17* 2>/dev/null | head -1)}
[ -n "$J" ] && export PATH="$J/bin:$PATH"
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
javac -d "$out" "$MOD"/android/src/main/java/app/leadfair/cardcapture/core/*.java "$MOD"/android/src/test/java/app/leadfair/cardcapture/core/*.java
cmd=${1:-synth}; shift || true
case "$cmd" in
  synth) java -cp "$out" app.leadfair.cardcapture.core.ReplayHarness synth "$MOD/fixtures" "$@" ;;
  heldout) java -cp "$out" app.leadfair.cardcapture.core.ReplayHarness heldout "$MOD/fixtures/heldout" "$@" ;;
  clip) java -cp "$out" app.leadfair.cardcapture.core.ReplayHarness clip "$@" ;;
  *) echo "usage: replay.sh synth|heldout|clip <dir>..."; exit 2 ;;
esac
