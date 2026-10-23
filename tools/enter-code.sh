#!/usr/bin/env bash
# Types the newest dev verification code (VERIFICATION_SENDER=log) into the focused field of one emulator.
# The code goes server log -> this shell variable -> adb input; it is never printed or written to a file.
# Usage: tools/enter-code.sh <adb-serial> [since, default 3m]
set -euo pipefail
serial=$1; since=${2:-3m}
ADB=${ANDROID_HOME:-$LOCALAPPDATA/Android/Sdk}/platform-tools/adb.exe
code=$(ssh -o BatchMode=yes nas "export PATH=\$PATH:/share/ZFS1_DATA/.qpkg/container-station/bin; export HOME=/tmp DOCKER_CONFIG=/tmp/.docker; docker logs --since $since msgr-lab-server-1 2>&1 | grep -o '\"verificationCode\":\"[0-9]*\"' | tail -1 | grep -o '[0-9]\{6\}'")
[ ${#code} -eq 6 ] || { echo "no verification code in the last $since of the server log" >&2; exit 1; }
"$ADB" -s "$serial" shell input text "$code"
unset code
echo "code entered on $serial"
