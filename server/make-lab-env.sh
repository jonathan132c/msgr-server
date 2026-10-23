#!/bin/sh
# Generates the MSGR Lab dev env file ON THE NAS, once. Secrets are random, written with umask 077 straight
# into the file (mode 600, outside git), never echoed, never on an argv. Refuses to overwrite an existing file
# (rotating the DB passwords on an existing volume needs deploy/initdb/10-app-role.sh re-run; see RUNBOOK).
# Usage (from SRMAIN03, Git Bash):  ssh nas 'sh -s' < server/make-lab-env.sh
set -eu
LAB=/share/Container/msgr-lab
ENVF=$LAB/secrets/lab.env
HOST=msgr-lab.192-168-86-99.sslip.io
PORT=8743
umask 077
mkdir -p "$LAB/secrets"
chmod 700 "$LAB" "$LAB/secrets"
if [ -e "$ENVF" ]; then echo "lab.env already exists; not overwriting"; exit 0; fi
rnd() { openssl rand -hex "$1"; }
tmp=$ENVF.tmp
{
  pgpw=$(rnd 24); apppw=$(rnd 24)
  echo "# MSGR Lab dev env, generated $(date -u +%Y-%m-%dT%H:%M:%SZ). Dev-only secrets. Never commit or print."
  echo "POSTGRES_USER=msgr_admin"
  echo "POSTGRES_PASSWORD=$pgpw"
  echo "POSTGRES_DB=msgr"
  echo "APP_DB_USER=msgr_app"
  echo "APP_DB_PASSWORD=$apppw"
  echo "DATABASE_URL=postgres://msgr_app:$apppw@postgres:5432/msgr"
  echo "PUBLIC_BASE_URL=https://$HOST:$PORT"
  echo "VERIFICATION_SENDER=log"
  echo "ARGON2_MEMORY_KIB=19456"
  echo "RATE_LIMIT_PER_MIN=300"
  echo "NUMBER_HASH_PEPPER=$(rnd 32)"
  echo "MSGR_DESTINATION_SEAL_SECRET=$(rnd 32)"
  echo "TURN_SECRET=$(rnd 32)"
  echo "TURN_URIS=turn:$HOST:3478?transport=udp,turns:$HOST:5349?transport=tcp"
  echo "TURN_EXTERNAL_IP=192.168.86.99"
  echo "MSGR_DOMAIN=$HOST"
} > "$tmp"
chmod 600 "$tmp"
mv "$tmp" "$ENVF"
echo "lab.env created (mode $(stat -c %a "$ENVF"))"
