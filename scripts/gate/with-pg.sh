#!/usr/bin/env bash
# Run the test suite against a throwaway Postgres so the database suites EXECUTE instead of printing
# SKIPPED. Without MSGR_TEST_DATABASE_URL every DB-backed criterion on this board is judged on a test
# name that never ran (the vacuous-pass shape). Usage: scripts/gate/with-pg.sh [npm-test-args...]
#
# Honours an existing MSGR_TEST_DATABASE_URL (CI's `services: postgres` sets one) and otherwise starts
# postgres:16-alpine on a free host port, waits for it, runs the tests, and removes the container.
# With no arguments (the full gate) it runs `npm run test:coverage`, so the local gate enforces the
# coverage-baseline.json floors CI enforces; with arguments (a focused run) it runs `npm test -- <args>`.
set -euo pipefail
cd "$(dirname "$0")/../.."

run_tests() {
  if [ "$#" -eq 0 ]; then npm run test:coverage; else npm test -- "$@"; fi
}

if [ -n "${MSGR_TEST_DATABASE_URL:-}" ]; then
  run_tests "$@"
  exit
fi

# A missing or stopped Docker is a host precondition, not a test result: exit 125 (incomplete, the
# lane refunds and retries) instead of 1, which would read as a red gate and burn a repair round.
command -v docker >/dev/null || { echo "with-pg: docker is not installed and MSGR_TEST_DATABASE_URL is unset — the DB suites cannot run" >&2; exit 125; }
docker info >/dev/null 2>&1 || { echo "with-pg: the docker daemon is not running and MSGR_TEST_DATABASE_URL is unset — the DB suites cannot run" >&2; exit 125; }

name="msgr-gate-pg-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=scratch -p 127.0.0.1::5432 postgres:16-alpine >/dev/null
port=$(docker port "$name" 5432/tcp | head -1 | sed 's/.*://')
for _ in $(seq 1 60); do
  if docker exec "$name" pg_isready -U postgres -d scratch >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec "$name" pg_isready -U postgres -d scratch >/dev/null || { echo "with-pg: postgres never became ready" >&2; exit 125; }

export MSGR_TEST_DATABASE_URL="postgres://postgres:pw@127.0.0.1:${port}/scratch"
run_tests "$@"
