#!/usr/bin/env bash
# Runs flows of several suites in one go, each with the setup its own runner gives it (device key, invites, consent
# texts, the conversation seed), on an emulator with the fixture build. Used for the sign-in edge cases below and for
# re-running a mixed set of flows after a change.
#   run.sh flow.yaml ...          one JUnit per flow -> $E2E_OUT (default results/ here)
# signin/park-offline.yaml must be followed by signin/signed-out.yaml: between the two the runner ends the invited
# person's session on the server.
# Needs the device backend (e2e/lib/backend.sh) and the fixture build against it. Env: see e2e/lib/common.sh;
# FLOW_API: the server address the app types in (default $API; on the emulator http://10.0.2.2:$API_PORT, so that
# airplane mode really cuts the app off); LEADFAIR_DB: the backend's database (default leadfair_e2e).
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
source "$HERE/../lib/common.sh"
e2e_out
DB=${LEADFAIR_DB:-leadfair_e2e}
FX=$FIXTURES
D=$EN1_DIR
psql() { psql_db -d "$DB" -Atq "$@"; }
owner() { dev_token owner@demo.test; }
cd "$ROOT"
KEY=$(seed_key)
OWNER=$(owner)
EVENT=$(curl -sf "$API/api/events" -H "authorization: Bearer $OWNER" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);console.log((j.events??j).find(e=>e.name==="Demo Messe 2027").id)})')
curl -sf -X PUT "$API/api/events/$EVENT/badge-provider" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d '{"provider":{"provider":"fake"}}' >/dev/null
invite() {
  curl -sf -X POST "$API/api/auth/invites" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d "{\"invitees\":[{\"email\":\"$1\"}],\"role\":\"booth_staff\",\"eventId\":\"$EVENT\"}" >/dev/null
  curl -sf "$API/api/dev/last-link?email=$1" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).link.split("/i/")[1].split("?")[0]))'
}
join() { curl -sf -X POST "$API/api/auth/join-codes" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d "{\"eventId\":\"$EVENT\"}" | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).url.split("/j/")[1]))'; }
# consent texts as the consent runner publishes them: fresh versions
VER="v2.$(date +%H%M%S)"
TEXT_DE="Ja, die Demo GmbH darf mir das Angebot und gelegentlich News per E-Mail schicken. Widerruf jederzeit, Fassung $VER."
TEXT_EN="Yes, Demo GmbH may e-mail me the offer and occasional news. I can withdraw at any time, version $VER."
publish() { node -e 'const [p,l,v,b]=process.argv.slice(1);console.log(JSON.stringify({purpose:p,language:l,version:v,body:b}))' "$1" "$2" "$VER" "$3" | curl -sf -X POST "$API/api/consent-notices" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' -d @- | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).id))'; }
ID_DE=$(publish marketing_email de "$TEXT_DE"); ID_EN=$(publish marketing_email en "$TEXT_EN")
publish capture_notice de "Die Demo GmbH speichert Ihre Kontaktdaten aus dem Gespräch. Datenschutzhinweise: https://demo.example/datenschutz" >/dev/null
publish capture_notice en "Demo GmbH stores your contact details from our conversation. Privacy notice: https://demo.example/privacy" >/dev/null
tombstone() { psql -c "select set_config('app.tenant_id', '00000000-0000-4000-8000-00000000d3e0', false); update lead set deleted_at = now() where tenant_id = '00000000-0000-4000-8000-00000000d3e0' and deleted_at is null;" >/dev/null; }
adb shell pm clear app.leadfair.capture >/dev/null
adb shell cmd connectivity airplane-mode enable || true; sleep 2; adb shell cmd connectivity airplane-mode disable || true
status=0
EMAIL=""; EMAIL2=""
for f in "$@"; do
  f=$(cd "$(dirname "$f")" && pwd)/$(basename "$f")
  name=$(basename "$f" .yaml)
  adb shell cmd connectivity airplane-mode disable || true
  # every flow starts from a cleared app, as in its own suite's runner, except chained ones (the session sequence, signed-out)
  case "$f" in */e2e/session/*|*/signed-out.yaml) ;; *) adb shell pm clear app.leadfair.capture >/dev/null ;; esac
  adb shell pm grant app.leadfair.capture android.permission.CAMERA || true
  push_fixtures
  pre="${f%.yaml}.pre.sh"; [ -x "$pre" ] && "$pre"
  extra=()
  case "$f" in
    */e2e/conversation/flows/*)
      SAMEP=0; [ "$name" = us209-samep ] && SAMEP=1
      SEED=$(SAMEP=$SAMEP API=$API node --env-file-if-exists=.env "$ROOT/apps/mobile/e2e/conversation/seed.mjs")
      extra=(-e EVENT="$(echo "$SEED" | sed -n 's/^EVENT=//p')")
      adb shell pm clear app.leadfair.capture >/dev/null; adb shell pm grant app.leadfair.capture android.permission.CAMERA
      push_fixtures; adb push "$ROOT/apps/mobile/e2e/conversation/fixtures/role-erika.jpg" $D/codes/ >/dev/null
      open_fixtures ;;
    # the reminders runner starts its suite from a clean booth day; flows of other suites leave codes and leads behind
    */e2e/reminders/flows/*) tombstone; adb shell pm clear app.leadfair.capture >/dev/null; adb shell pm grant app.leadfair.capture android.permission.CAMERA; push_fixtures ;;
  esac
  case "$name" in
    park-offline) EMAIL="s1a-$(date +%s%N | tail -c 9)@agency.example"; EMAIL2="s1b-$(date +%s%N | tail -c 9)@agency.example" ;;
    signed-out) psql -c "update auth_session set revoked_at = now(), revoke_reason = 'device-test' where email = '$EMAIL' and revoked_at is null" ;;
    *) EMAIL="staff-$(date +%s%N | tail -c 9)@agency.example"; EMAIL2="staff2-$(date +%s%N | tail -c 9)@agency.example" ;;
  esac
  # invites only for the flows that use them (the API throttles invite creation)
  INV1=""; INV2=""; INV3=""; JOINC=""
  case "$f" in
    */e2e/signin/signed-out.yaml) INV2=$(invite "$EMAIL2") ;;
    */e2e/signin/park-offline.yaml) INV1=$(invite "$EMAIL") ;;
    */e2e/session/*) INV1=$(invite "$EMAIL"); INV2=$(invite "$EMAIL2"); INV3=$(invite "staff3-$(date +%s%N | tail -c 9)@agency.example"); JOINC=$(join) ;;
  esac
  [ "$name" != park-offline ] || INV_A="$INV1"
  (cd "$(dirname "$f")" && "$MAESTRO" --device "$ANDROID_SERIAL" test \
    -e DEVICE_KEY="$KEY" -e API="${FLOW_API:-$API}" -e HOST_API="$API" -e API_HOST="$API" -e OWNER="$OWNER" -e RUN="$(date +%s)" \
    -e INVITE="${INV1:-${INV_A:-}}" -e INVITE2="$INV2" -e INVITE3="$INV3" -e JOIN="$JOINC" \
    -e EMAIL="$EMAIL" -e EMAIL2="$EMAIL2" -e VER="$VER" -e ID_DE="$ID_DE" -e ID_EN="$ID_EN" -e TEXT_DE="$TEXT_DE" -e TEXT_EN="$TEXT_EN" -e STAMP="$(date +%H%M%S)" \
    "${extra[@]}" --format junit --output "$OUT/$name.xml" "$f") || status=1
done
adb shell cmd connectivity airplane-mode disable || true
exit $status
