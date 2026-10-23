#!/usr/bin/env bash
# MSGR Lab: the request's section-8 actions as thin, readable wrappers around docker compose (over ssh to the
# QNAP), gradlew, emulator and adb. Run from Git Bash on SRMAIN03. Every command prints what it runs.
#   server:  ./lab.sh start|stop|status|health|deploy|sync|backup|logs|code|tls|reset-server --yes
#   android: ./lab.sh setup|gate|build|emulators|install|launch|register|test [--restart-server --relaunch]
#            ./lab.sh reset-apps|diag            (RUNBOOK.md explains each)
set -euo pipefail

LAB_DIR=$(cd "$(dirname "$0")" && pwd)
MSGR_ROOT=$(cd "$LAB_DIR/.." && pwd)
ANDROID_REPO=$MSGR_ROOT/msgr-android
SERVER_REPO=$MSGR_ROOT/msgr-server
export ANDROID_HOME=${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}
# The Android gate's :coverageCheck execs `python3`; on Windows that must be a real .exe on PATH. A local venv copy
# (`./lab.sh setup`, gitignored .tools/) provides it for these commands only: no global PATH change.
export PATH="$LAB_DIR/.tools/py3shim/Scripts:$PATH"
ADB=$ANDROID_HOME/platform-tools/adb.exe
EMU=$ANDROID_HOME/emulator/emulator.exe
HOST=msgr-lab.192-168-86-99.sslip.io
URL=https://$HOST:8743
CA=$LAB_DIR/tls/msgr-lab-root.crt          # public lab root cert (fetched by `tls`), gitignored
PKG=app.msgr.android.lab
AVDS=(msgr-lab-daniel msgr-lab-jon)        # Emulator A "Daniel Test" on 5554, Emulator B "Jon Test" on 5556
SERIALS=(emulator-5554 emulator-5556)
NAS_LAB=/share/Container/msgr-lab
# shellcheck disable=SC2016
NAS_ENV='export PATH=$PATH:/share/ZFS1_DATA/.qpkg/container-station/bin; export HOME=/tmp DOCKER_CONFIG=/tmp/.docker; cd '$NAS_LAB'; export MSGR_BUILD_SHA=$(cat src/.lab-source-sha);'
COMPOSE="docker compose -p msgr-lab --env-file secrets/lab.env -f src/deploy/compose.yml -f lab/compose.lab.yml"

nas() { echo "+ nas: $*" >&2; ssh -o BatchMode=yes nas "$NAS_ENV $*"; }
run() { echo "+ $*" >&2; "$@"; }
pin() { openssl x509 -in "$CA" -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64; }

cmd=${1:-help}; shift || true
case $cmd in
  setup)
    [ -x "$LAB_DIR/.tools/py3shim/Scripts/python3.exe" ] || {
      run python -m venv "$LAB_DIR/.tools/py3shim"
      cp "$LAB_DIR/.tools/py3shim/Scripts/python.exe" "$LAB_DIR/.tools/py3shim/Scripts/python3.exe"; }
    for r in msgr-server msgr-android msgr-ios; do
      cp "$LAB_DIR/hooks/pre-push" "$MSGR_ROOT/$r/.git/hooks/pre-push"
      git -C "$MSGR_ROOT/$r" config push.default current
    done
    echo "python3 shim + pre-push guards installed" ;;
  start)  nas "$COMPOSE up -d && $COMPOSE ps" ;;
  stop)   nas "$COMPOSE stop" ;;
  status) nas "$COMPOSE ps" ;;
  health)
    nas "$COMPOSE ps --format '{{.Name}} {{.Status}}'"
    run curl -sS --ssl-no-revoke --cacert "$CA" "$URL/healthz"; echo ;;
  backup)
    # pg_dump inside the postgres container as the bootstrap superuser; written 0600 on the NAS, never copied off.
    # Dumps to a plain file first so pg_dump's own exit status decides success (no pipeline masking it), then refuses
    # an empty or header-less dump. deploy and reset-server stop if this fails.
    nas "umask 077; mkdir -p backups; chmod 700 backups; f=backups/msgr-\$(date -u +%Y%m%dT%H%M%SZ).sql; $COMPOSE exec -T postgres sh -c 'pg_dump -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\"' > \$f && head -c 4096 \$f | grep -q 'PostgreSQL database dump' && gzip \$f && chmod 600 \$f.gz && ls -l \$f.gz || { echo 'BACKUP FAILED' >&2; rm -f \$f; exit 1; }" ;;
  deploy)
    # Ship the msgr-server lab/main HEAD (git archive, no working-tree files), back up first, rebuild, migrate on boot.
    sha=$(git -C "$SERVER_REPO" rev-parse HEAD)
    "$0" backup
    echo "+ deploying msgr-server $sha" >&2
    git -C "$SERVER_REPO" archive --format=tar HEAD | ssh -o BatchMode=yes nas \
      "set -e; rm -rf $NAS_LAB/src.new; mkdir -p $NAS_LAB/src.new; tar -C $NAS_LAB/src.new -xf -; echo $sha > $NAS_LAB/src.new/.lab-source-sha; rm -rf $NAS_LAB/src.prev; mv $NAS_LAB/src $NAS_LAB/src.prev; mv $NAS_LAB/src.new $NAS_LAB/src"
    "$0" sync
    nas "$COMPOSE up -d --build && $COMPOSE ps" ;;
  sync)
    # Copies the committed lab override + Caddyfile to the NAS (the running stack must match git) and records the SHA.
    lab_sha=$(git -C "$LAB_DIR" rev-parse HEAD)
    [ -z "$(git -C "$LAB_DIR" status --porcelain -- server)" ] || { echo "lab/server has uncommitted changes" >&2; exit 1; }
    tar -C "$LAB_DIR/server" -cf - compose.lab.yml Caddyfile.lab | ssh -o BatchMode=yes nas \
      "set -e; tar -C $NAS_LAB/lab -xf -; echo $lab_sha > $NAS_LAB/lab/.lab-repo-sha"
    echo "synced lab override $lab_sha (run ./lab.sh start or deploy to apply)" ;;
  logs)   nas "$COMPOSE logs --tail ${1:-100} server caddy | grep -v verificationCode" ;;
  code)
    # Latest dev verification code from the log sender (VERIFICATION_SENDER=log). Interactive use only; never paste it.
    nas "$COMPOSE logs --no-log-prefix --since ${1:-15m} server | grep -o '\"verificationCode\":\"[0-9]*\"' | tail -1 | grep -o '[0-9]\\{4,\\}'" ;;
  tls)
    mkdir -p "$LAB_DIR/tls"
    nas "$COMPOSE exec -T caddy cat /data/caddy/pki/authorities/local/root.crt" > "$CA"
    openssl x509 -in "$CA" -noout -subject -enddate; echo "pin=$(pin)" ;;
  gate)   (cd "$ANDROID_REPO" && run ./gradlew build check) ;;
  build)
    [ -f "$CA" ] || "$0" tls
    (cd "$ANDROID_REPO" && run ./gradlew :app:assembleLab -PMSGR_BASE_URL="$URL" -PMSGR_PUBLIC_BASE_URL="$URL" \
      -PMSGR_HOST_PIN="$(pin)" -PMSGR_LAB_CA_FILE="$CA")
    ls -l "$ANDROID_REPO"/app/build/outputs/apk/lab/*.apk ;;
  emulators)
    for i in 0 1; do
      if "$ADB" devices | grep -q "^${SERIALS[$i]}"; then echo "${AVDS[$i]} already running as ${SERIALS[$i]}"; continue; fi
      port=${SERIALS[$i]#emulator-}
      echo "+ $EMU -avd ${AVDS[$i]} -port $port" >&2
      (cd / && "$EMU" -avd "${AVDS[$i]}" -port "$port" -no-snapshot-save -no-boot-anim >/dev/null 2>&1 &)
    done
    for s in "${SERIALS[@]}"; do run "$ADB" -s "$s" wait-for-device shell 'while [ "$(getprop sys.boot_completed)" != 1 ]; do sleep 2; done'; done
    "$ADB" devices -l ;;
  install)
    apk=$(ls "$ANDROID_REPO"/app/build/outputs/apk/lab/*.apk | head -1)
    for s in "${SERIALS[@]}"; do run "$ADB" -s "$s" install -r -g "$apk"; done ;;
  launch)
    for s in "${SERIALS[@]}"; do run "$ADB" -s "$s" shell monkey -p "$PKG" -c android.intent.category.LAUNCHER 1 >/dev/null; done ;;
  test)   run python -I "$LAB_DIR/tools/e2e.py" "$@" ;;
  register)
    # Fresh accounts on both emulators through the app's own flow, then an accepted 1:1 chat between them.
    jon_out=$(python -I "$LAB_DIR/tools/register.py" jon | tee /dev/stderr)
    jon_user=$(echo "$jon_out" | sed -n 's/.*username \(jontest\.[0-9]*\).*/\1/p' | tail -1)
    [ -n "$jon_user" ] || { echo "could not read Jon Test's username" >&2; exit 1; }
    run python -I "$LAB_DIR/tools/register.py" daniel --chat "$jon_user"
    run python -I "$LAB_DIR/tools/register.py" jon --accept "Daniel Test" ;;
  reset-apps)
    # Wipes each emulator's lab app (keys, msgr.db, credential). The server keeps the old accounts until the same
    # numbers re-register (re-registration replaces the device and its keys) or reset-server is run.
    for s in "${SERIALS[@]}"; do run "$ADB" -s "$s" shell pm clear "$PKG"; done ;;
  reset-server)
    # DESTRUCTIVE to lab data only: backs up, then drops the msgr-lab postgres volume and recreates it empty.
    [ "${1:-}" = "--yes" ] || { echo "reset-server deletes every lab account and message; rerun with --yes" >&2; exit 2; }
    "$0" backup
    nas "$COMPOSE down && docker volume rm msgr-lab_pgdata && $COMPOSE up -d && $COMPOSE ps" ;;
  diag)
    out=$LAB_DIR/../lab-evidence/diag-$(date -u +%Y%m%dT%H%M%SZ); mkdir -p "$out"
    "$0" health > "$out/health.txt" 2>&1 || true
    "$0" logs 300 > "$out/server-logs.txt" 2>&1 || true
    for s in "${SERIALS[@]}"; do
      "$ADB" -s "$s" shell dumpsys package "$PKG" | grep -E "versionName|firstInstallTime|lastUpdateTime" > "$out/$s-package.txt" 2>&1 || true
      "$ADB" -s "$s" logcat -d -t 2000 > "$out/$s-logcat.txt" 2>&1 || true
    done
    echo "diagnostics in $out (contains logs: keep out of git)" ;;
  *) sed -n '2,7p' "$0" ;;
esac
