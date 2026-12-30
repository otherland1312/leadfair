#!/usr/bin/env bash
# @relation(US-117, US-223, US-230, US-231, US-232, US-233, scope=file)
# Consent device tests on an emulator with the fixture build.
#   run.sh [flow ...]     default: every us*.yaml here; JUnit -> results/
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it (e2e/lib/build-android.sh en1).
# Publishes fresh DE/EN consent and notice versions first, so every run proves that the phone shows the newest
# published text and stores its id. Env: see e2e/lib/common.sh.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
KEY=$(seed_key)
OWNER=$(dev_token owner@demo.test)
VER="v2.$(date +%H%M%S)"
TEXT_DE="Ja, die Demo GmbH darf mir das Angebot und gelegentlich News per E-Mail schicken. Widerruf jederzeit, Fassung $VER."
TEXT_EN="Yes, Demo GmbH may e-mail me the offer and occasional news. I can withdraw at any time, version $VER."
NOTICE_DE="Die Demo GmbH speichert Ihre Kontaktdaten aus dem Gespräch. Datenschutzhinweise: https://demo.example/datenschutz"
NOTICE_EN="Demo GmbH stores your contact details from our conversation. Privacy notice: https://demo.example/privacy"
publish() { # purpose language body -> id
  node -e 'const [p,l,v,b]=process.argv.slice(1);console.log(JSON.stringify({purpose:p,language:l,version:v,body:b}))' "$1" "$2" "$VER" "$3" |
    curl -sf -X POST "$API/api/consent-notices" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d @- | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).id))'
}
ID_DE=$(publish marketing_email de "$TEXT_DE")
ID_EN=$(publish marketing_email en "$TEXT_EN")
publish capture_notice de "$NOTICE_DE" >/dev/null
publish capture_notice en "$NOTICE_EN" >/dev/null
echo "published $VER: marketing de=$ID_DE en=$ID_EN"
app_clear
network_on
flows=("$@")
[ ${#flows[@]} -eq 0 ] && flows=("$HERE"/us*.yaml)
adb logcat -c
adb logcat -v raw ReactNativeJS:I '*:S' > "$OUT/logcat.txt" &
LOGCAT=$!
status=0
for f in "${flows[@]}"; do
  name=$(basename "$f" .yaml)
  "$MAESTRO" --device "$ANDROID_SERIAL" test -e DEVICE_KEY="$KEY" -e API="$API" -e VER="$VER" -e ID_DE="$ID_DE" -e ID_EN="$ID_EN" \
    -e TEXT_DE="$TEXT_DE" -e TEXT_EN="$TEXT_EN" -e STAMP="$(date +%H%M%S)" --format junit --output "$OUT/$name.xml" "$f" || { status=1; flow_reset; }
done
kill $LOGCAT 2>/dev/null || true
exit $status
