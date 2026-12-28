#!/usr/bin/env bash
# The device backend for the device tests: the API (mock LLM, dev auth, mail in memory) and its own PowerSync, on
# a database of its own, so a test run never touches your dev data. Run from anywhere:
#   apps/mobile/e2e/lib/backend.sh setup     create and seed the database, its sync database and PowerSync's storage
#   apps/mobile/e2e/lib/backend.sh start     start the API and PowerSync (again after a reboot)
#   apps/mobile/e2e/lib/backend.sh stop | drop
# Env (defaults): API_PORT (8891), PS_PORT (8895), E2E_DB (leadfair_e2e), E2E_COMPOSE (leadfair-e2e),
# E2E_LOG (${TMPDIR:-/tmp}/leadfair-e2e), DB_CONTAINER (leadfair-db-1). Postgres and the rest come from the repo's .env.
# The emulator reaches the API as http://10.0.2.2:$API_PORT: build the app with that EXPO_PUBLIC_API_URL.
# FEED_PUMP=1: mirror the sync projections with feed-pump.mjs instead of logical replication, for a Postgres that has
# no free logical-replication worker (max_logical_replication_workers).
set -euo pipefail
cd "$(dirname "$0")/../../../.."
export PORT=${API_PORT:-8891} POWERSYNC_PORT=${PS_PORT:-8895}
export POWERSYNC_URL=http://localhost:$POWERSYNC_PORT LEADFAIR_DB=${E2E_DB:-leadfair_e2e}
export POWERSYNC_STORAGE_DB=leadfair_powersync_${LEADFAIR_DB#leadfair_} PUMP_DB=$LEADFAIR_DB
export LLM_MODE=mock LICENSE_ENFORCEMENT=off MAIL_PROVIDER=memory CONSOLE_PUBLIC_URL=http://10.0.2.2:$PORT/console
PROJECT=${E2E_COMPOSE:-leadfair-e2e}
LOG=${E2E_LOG:-${TMPDIR:-/tmp}/leadfair-e2e}
mkdir -p "$LOG"
db() { sed -n "s|^$1=||p" .env | sed "s|/[a-z0-9_]*\$|/$LEADFAIR_DB|"; }
export DATABASE_URL=$(db DATABASE_URL) DATABASE_OWNER_URL=$(db DATABASE_OWNER_URL) DATABASE_JOBS_URL=$(db DATABASE_JOBS_URL)
psql_() { docker exec -i "${DB_CONTAINER:-${LEADFAIR_DB_CONTAINER:-leadfair-db-1}}" psql -U postgres "$@"; }
sub="${LEADFAIR_DB}_sync_feed"
has_sub() { [ -n "$(psql_ -d "${LEADFAIR_DB}_sync" -tAc "select 1 from pg_subscription where subname = '$sub'")" ]; }
stop() {
  for p in api pump; do [ -f "$LOG/$p.pid" ] && kill "$(cat "$LOG/$p.pid")" 2>/dev/null || true; rm -f "$LOG/$p.pid"; done
  docker compose -p "$PROJECT" --profile sync down --remove-orphans 2>/dev/null || true
}
case "${1:-start}" in
  setup)
    node --env-file-if-exists=.env packages/db/src/bootstrap.ts "$LEADFAIR_DB"
    node --env-file-if-exists=.env packages/db/src/migrate.ts
    node --env-file-if-exists=.env apps/api/src/seed.ts >/dev/null
    node --env-file-if-exists=.env --input-type=module -e '
      const { setupSyncDb, requireEnv } = await import("@leadfair/db");
      await setupSyncDb({ adminUrl: requireEnv("DATABASE_ADMIN_URL"), db: process.env.LEADFAIR_DB, feedPassword: requireEnv("LEADFAIR_SYNC_FEED_PASSWORD"), log: console.log, waitMs: 8000 })
        .catch((e) => console.log("feed not ready (" + e.message + "): set FEED_PUMP=1 if the server has no free replication worker"));'
    if [ "${FEED_PUMP:-0}" = 1 ] && has_sub; then
      # the pump mirrors instead: drop the idle subscription and its slot
      psql_ -d "${LEADFAIR_DB}_sync" -c "alter subscription $sub disable" -c "alter subscription $sub set (slot_name = NONE)" -c "drop subscription $sub" >/dev/null
      psql_ -d "$LEADFAIR_DB" -tAc "select pg_drop_replication_slot('$sub') from pg_replication_slots where slot_name = '$sub'" >/dev/null
    fi
    psql_ -tAc "select 1 from pg_database where datname = '$POWERSYNC_STORAGE_DB'" | grep -q 1 \
      || psql_ -c "create database $POWERSYNC_STORAGE_DB owner leadfair_ps_storage" >/dev/null
    echo "setup done: $LEADFAIR_DB, ${LEADFAIR_DB}_sync, $POWERSYNC_STORAGE_DB"
    ;;
  start)
    if ! curl -sf "localhost:$PORT/api/health" >/dev/null; then
      setsid nohup node --env-file-if-exists=.env apps/api/src/server.ts > "$LOG/api.log" 2>&1 < /dev/null &
      echo $! > "$LOG/api.pid"
    fi
    if ! has_sub && ! { [ -f "$LOG/pump.pid" ] && kill -0 "$(cat "$LOG/pump.pid")" 2>/dev/null; }; then
      setsid nohup node --env-file-if-exists=.env apps/mobile/e2e/lib/feed-pump.mjs > "$LOG/pump.log" 2>&1 < /dev/null &
      echo $! > "$LOG/pump.pid"
    fi
    docker compose -p "$PROJECT" --profile sync up -d powersync >/dev/null
    for _ in $(seq 1 40); do curl -sf "localhost:$PORT/api/health" >/dev/null && break; sleep 1; done
    curl -sf "localhost:$PORT/api/health" >/dev/null && echo "api up :$PORT, powersync :$POWERSYNC_PORT ($PROJECT)"
    seed=$(node --env-file-if-exists=.env apps/api/src/seed.ts 2>/dev/null | grep -o 'lfk_[A-Za-z0-9_-]*' | head -1)
    echo "booth device key: $seed"
    ;;
  stop) stop ;;
  drop)
    stop
    for d in "${LEADFAIR_DB}_sync" "$LEADFAIR_DB" "$POWERSYNC_STORAGE_DB"; do
      psql_ -tAc "select pg_drop_replication_slot(slot_name) from pg_replication_slots where database = '$d' and not active" >/dev/null || true
      psql_ -c "drop database if exists $d with (force)" >/dev/null
    done
    echo "dropped $LEADFAIR_DB, ${LEADFAIR_DB}_sync, $POWERSYNC_STORAGE_DB"
    ;;
  *) echo "usage: backend.sh setup | start | stop | drop"; exit 2 ;;
esac
