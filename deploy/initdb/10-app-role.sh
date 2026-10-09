#!/usr/bin/env bash
# Least-privilege database role for the relay (MSGR-11.3, fixing a MSGR-1.9
# review nit): the server must never connect as POSTGRES_USER, the bootstrap
# superuser. This creates APP_DB_USER as a plain LOGIN role and makes it the
# owner of POSTGRES_DB and of every existing table in public, which is all the
# migrations need (CREATE TABLE/INDEX in public, schema_migrations,
# pg_advisory_lock; no extensions, functions or schemas as of 0009).
#
# Idempotent, so it serves both paths:
#   - first boot: postgres:16 runs it from /docker-entrypoint-initdb.d on an
#     empty volume (deploy/compose.yml mounts deploy/initdb there, read-only);
#   - an existing volume: run it once by hand, see deploy/README.md "Upgrading".
# Re-running it also re-asserts NOSUPERUSER and resets the role's password to
# APP_DB_PASSWORD, so it doubles as the rotation step.
set -euo pipefail

fail() { echo "10-app-role: $*" >&2; exit 1; }

[ -n "${POSTGRES_USER:-}" ] || fail 'POSTGRES_USER is unset'
db="${POSTGRES_DB:-$POSTGRES_USER}"
[ -n "${APP_DB_USER:-}" ] || fail 'APP_DB_USER is unset or empty (set it in deploy/.env)'
[ -n "${APP_DB_PASSWORD:-}" ] || fail 'APP_DB_PASSWORD is unset or empty (set it in deploy/.env)'
# The whole point is a role that is NOT the superuser.
[ "$APP_DB_USER" != "$POSTGRES_USER" ] || fail 'APP_DB_USER must differ from POSTGRES_USER (the server must not connect as the superuser)'
# A plain lower-case identifier: it goes into DATABASE_URL unencoded and
# matches the role %I creates without case-folding surprises.
[[ "$APP_DB_USER" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || fail 'APP_DB_USER must match ^[a-z_][a-z0-9_]{0,62}$'

# Values travel only as psql -v variables and are quoted by psql (:'var') and
# format() (%I/%L); the heredoc is quoted so the shell never expands them.
psql -v ON_ERROR_STOP=1 --no-psqlrc --username "$POSTGRES_USER" --dbname "$db" \
  -v app_user="$APP_DB_USER" -v app_password="$APP_DB_PASSWORD" -v db="$db" <<'SQL'
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'app_user', :'app_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec
SELECT format('ALTER ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L', :'app_user', :'app_password')
\gexec
-- On postgres:16 public is owned by pg_database_owner, so owning the database
-- grants CREATE on public.
SELECT format('ALTER DATABASE %I OWNER TO %I', :'db', :'app_user')
\gexec
-- No-op on a fresh volume; on an existing deploy it hands the tables the old
-- superuser connection created to the app role. Serial/identity sequences and
-- indexes follow their table.
SELECT format('ALTER TABLE public.%I OWNER TO %I', tablename, :'app_user')
FROM pg_tables WHERE schemaname = 'public' AND tableowner <> :'app_user'
\gexec
SQL
echo "10-app-role: $APP_DB_USER owns $db"
