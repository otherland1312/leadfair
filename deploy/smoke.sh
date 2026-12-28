#!/usr/bin/env bash
# Boot test of the server image in production mode, against a throwaway Postgres.
#   deploy/smoke.sh [image]        default image: leadfair:smoke (built from the repository root)
# Checks: schema setup from the image, the API boots with NODE_ENV=production and AUTH_MODE=oidc,
# health and readiness answer, the console is served, the Docker HEALTHCHECK turns healthy, and the
# production guards refuse AUTH_MODE=dev and a missing master key. Removes everything it started.
set -euo pipefail

IMAGE="${1:-leadfair:smoke}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
RUN="leadfair-smoke-$$"
NET="$RUN-net"
PORT="${SMOKE_PORT:-18787}"

if [[ $# -eq 0 ]]; then docker build -q -t "$IMAGE" "$ROOT" >/dev/null; fi

cleanup() {
  docker rm -f "$RUN-api" "$RUN-db" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}
trap cleanup EXIT

secret() { openssl rand -base64 32; }
pw() { openssl rand -hex 16; }
PG_PW="$(pw)"; OWNER_PW="$(pw)"; APP_PW="$(pw)"; JOBS_PW="$(pw)"
DB="leadfair"
ENV=(
  -e NODE_ENV=production -e EDITION=selfhosted -e AUTH_MODE=oidc
  -e OIDC_ISSUER=https://id.leadfair.example -e OIDC_AUDIENCE=leadfair -e OIDC_CONSOLE_CLIENT_ID=console
  -e LEADFAIR_MASTER_KEY="$(secret)" -e POWERSYNC_JWT_SECRET="$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')"
  -e LEADFAIR_DB="$DB" -e LEADFAIR_OWNER_PASSWORD="$OWNER_PW" -e LEADFAIR_APP_PASSWORD="$APP_PW" -e LEADFAIR_JOBS_PASSWORD="$JOBS_PW"
  -e DATABASE_ADMIN_URL="postgres://postgres:$PG_PW@$RUN-db:5432/postgres"
  -e DATABASE_OWNER_URL="postgres://leadfair_owner:$OWNER_PW@$RUN-db:5432/$DB"
  -e DATABASE_URL="postgres://leadfair_app:$APP_PW@$RUN-db:5432/$DB"
  -e DATABASE_JOBS_URL="postgres://leadfair_jobs:$JOBS_PW@$RUN-db:5432/$DB"
  -e CONSOLE_PUBLIC_URL=https://leadfair.example/console -e PUBLIC_API_URL=https://leadfair.example
  -e LLM_MODE=live
)

step() { printf '== %s\n' "$*"; }
fail() { printf 'SMOKE FAILED: %s\n' "$*" >&2; docker logs "$RUN-api" 2>&1 | tail -40 >&2 || true; exit 1; }

docker network create "$NET" >/dev/null
step "postgres"
docker run -d --name "$RUN-db" --network "$NET" -e POSTGRES_PASSWORD="$PG_PW" postgres:17-alpine \
  postgres -c wal_level=logical >/dev/null
for _ in $(seq 60); do docker exec "$RUN-db" pg_isready -U postgres -q 2>/dev/null && break; sleep 1; done
sleep 2

step "schema: bootstrap + migrate from the image"
docker run --rm --network "$NET" "${ENV[@]}" "$IMAGE" node packages/db/src/bootstrap.ts >/dev/null
docker run --rm --network "$NET" "${ENV[@]}" "$IMAGE" node packages/db/src/migrate.ts | tail -1

step "production guards"
if docker run --rm --network "$NET" "${ENV[@]}" -e AUTH_MODE=dev "$IMAGE" >/dev/null 2>&1; then
  fail "AUTH_MODE=dev was accepted in production"
fi
if docker run --rm --network "$NET" "${ENV[@]}" -e LEADFAIR_MASTER_KEY= "$IMAGE" >/dev/null 2>&1; then
  fail "the server started without LEADFAIR_MASTER_KEY"
fi

step "api"
docker run -d --name "$RUN-api" --network "$NET" -p "127.0.0.1:$PORT:8787" "${ENV[@]}" \
  --health-interval=2s --health-start-period=5s "$IMAGE" >/dev/null
for _ in $(seq 60); do curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1 && break; sleep 1; done
curl -fsS "http://127.0.0.1:$PORT/api/health" | grep -q '"ok":true' || fail "/api/health"
curl -fsS "http://127.0.0.1:$PORT/api/ready" >/dev/null || fail "/api/ready"
curl -fsS "http://127.0.0.1:$PORT/console/" | grep -qi "<html" || fail "console not served"
cfg="$(curl -fsS "http://127.0.0.1:$PORT/api/auth/config")"
grep -q '"mode":"oidc"' <<<"$cfg" || fail "auth config: $cfg"
grep -q '"edition":"selfhosted"' <<<"$cfg" || fail "edition: $cfg"
[[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$PORT/api/dev/login")" != 200 ]] || fail "dev login reachable"

step "docker healthcheck"
for _ in $(seq 30); do
  [[ "$(docker inspect -f '{{.State.Health.Status}}' "$RUN-api")" == healthy ]] && break
  sleep 2
done
[[ "$(docker inspect -f '{{.State.Health.Status}}' "$RUN-api")" == healthy ]] || fail "container not healthy"

step "ok: $IMAGE boots in production mode"
