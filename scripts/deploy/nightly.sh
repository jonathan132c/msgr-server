#!/usr/bin/env bash
# Run on the production host from a checkout already verified by CI.
# The deployment marker is written only after the exact revision answers HTTPS.
set -euo pipefail
umask 077
sha=${1:?usage: nightly.sh COMMIT_SHA DOMAIN}
domain=${2:?usage: nightly.sh COMMIT_SHA DOMAIN}
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo 'Invalid commit SHA' >&2; exit 1; }
[[ "$domain" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || { echo 'Invalid domain' >&2; exit 1; }
cd "$(dirname "$0")/../.."
state=${MSGR_DEPLOY_STATE_DIR:-/opt/msgr-server/.deploy}
mkdir -p "$state/backups"
exec 9>"$state/lock"
flock -n 9 || { echo 'Another deployment is running' >&2; exit 1; }
export MSGR_BUILD_SHA="$sha"
compose=(docker compose --env-file deploy/.env -f deploy/compose.yml)
healthy() {
  curl --fail --silent --show-error --max-time 10 "https://$domain/healthz" |
    python3 -c 'import json,sys
try:
    healthy = json.load(sys.stdin).get("buildSha") == sys.argv[1]
except (ValueError, AttributeError):
    healthy = False
sys.exit(0 if healthy else 1)' "$sha"
}
if [[ -f "$state/deployed-sha" ]] && [[ $(cat "$state/deployed-sha") == "$sha" ]] && healthy; then
  python3 scripts/deploy/check-turn.py "$domain"
  echo "Unchanged and healthy: $sha"
  exit 0
fi
test -f deploy/.env || { echo 'deploy/.env missing' >&2; exit 1; }
if [[ ! -r deploy/.env ]]; then
  # Keep the host's private env private. Elevate only Compose, using existing
  # noninteractive authorization, and never switch Docker daemons implicitly.
  daemon=$(docker info --format '{{.ID}}')
  privileged=(sudo -n env "MSGR_BUILD_SHA=$sha")
  privileged_daemon=$("${privileged[@]}" docker info --format '{{.ID}}')
  [[ -n "$daemon" && "$daemon" == "$privileged_daemon" ]] || { echo 'Privileged Docker daemon differs' >&2; exit 1; }
  compose=("${privileged[@]}" "${compose[@]}")
fi
# The actual client/plugin/config permission is authoritative, before mutation.
"${compose[@]}" config --quiet
# Build before stopping anything; build failures leave the running service alone.
"${compose[@]}" build server
if [[ -n $("${compose[@]}" ps -q postgres) ]]; then
  backup="$state/backups/$(date -u +%Y%m%dT%H%M%SZ)-$sha.dump"
  # Expand database credentials inside the container, never on the host.
  # shellcheck disable=SC2016
  "${compose[@]}" exec -T postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$backup.partial"
  test -s "$backup.partial"
  mv "$backup.partial" "$backup"
fi
"${compose[@]}" up -d --remove-orphans postgres server caddy
# Caddy must have obtained its certificate before coturn reads it.
ready=false
for _ in $(seq 1 30); do
  if healthy; then ready=true; break; fi
  sleep 2
done
$ready || { echo 'Exact deployed revision never became healthy; marker unchanged' >&2; exit 1; }
"${compose[@]}" up -d coturn
# A running container alone does not prove that the TLS listener loaded its certificate.
python3 scripts/deploy/check-turn.py "$domain"
printf '%s\n' "$sha" > "$state/deployed-sha.tmp"
mv "$state/deployed-sha.tmp" "$state/deployed-sha"
echo "Deployed and verified: $sha"
