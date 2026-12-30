#!/usr/bin/env bash
# @relation(US-415, scope=file)
# Before -switch.yaml: the booth key must see a second event "Second Messe 2027". Idempotent.
# API: the API as this host reaches it (default http://localhost:$API_PORT).
set -euo pipefail
API=${API:-http://localhost:${API_PORT:-8891}}
OWNER=$(curl -sf -X POST "$API/api/dev/login" -H 'content-type: application/json' -d '{"email":"owner@demo.test","mfa":true}' | node -e 'process.stdin.on("data",d=>console.log(JSON.parse(d).token))')
if ! curl -sf "$API/api/events" -H "authorization: Bearer $OWNER" | grep -q '"Second Messe 2027"'; then
  curl -sf -X POST "$API/api/events" -H "authorization: Bearer $OWNER" -H 'content-type: application/json' \
    -d '{"slug":"second-messe-2027","name":"Second Messe 2027","questionnaire":{"id":"q2","title":"Q2","questions":[]}}' >/dev/null
fi
