#!/usr/bin/env bash
# Run the test suite against a throwaway Postgres so the database suites EXECUTE instead of printing
# SKIPPED. Without MSGR_TEST_DATABASE_URL every DB-backed criterion on this board is judged on a test
# name that never ran (the vacuous-pass shape). Usage: scripts/gate/with-pg.sh [npm-test-args...]
#
# Honours an existing MSGR_TEST_DATABASE_URL (CI's `services: postgres` sets one) and otherwise starts
# postgres:16-alpine on a free host port, waits for it, runs `npm test`, and removes the container.
set -euo pipefail
cd "$(dirname "$0")/../.."

if [ -n "${MSGR_TEST_DATABASE_URL:-}" ]; then
  exec npm test -- "$@"
fi

command -v docker >/dev/null || { echo "with-pg: docker is not installed and MSGR_TEST_DATABASE_URL is unset — the DB suites cannot run" >&2; exit 1; }

name="msgr-gate-pg-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=scratch -p 127.0.0.1::5432 postgres:16-alpine >/dev/null
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -d scratch >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name" pg_isready -U postgres -d scratch >/dev/null || { echo "with-pg: postgres never became ready" >&2; exit 1; }

export MSGR_TEST_DATABASE_URL="postgres://postgres:pw@127.0.0.1:${port}/scratch"
npm test -- "$@"
