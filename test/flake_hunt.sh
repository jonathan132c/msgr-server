#!/usr/bin/env bash
# flake_hunt.sh — name the test rows that fail only when CPU time is scarce. REPORT ONLY.
#
# Usage:
#   bash test/flake_hunt.sh '<gate command>' [N] [K]
#     <gate command>  the test command, run N times through `bash -c` from the current directory
#     N               runs (default 8)
#     K               busy-loop CPU hogs kept alive for every run (default: this host's core count)
#
#   Prints one `FLAKE  red r/N  green g/N  <row>` line per test row that was red in at least one
#   run and green in at least one other — or that no flake was seen — and EXITS 0 EITHER WAY: it
#   is a report, never a gate. A row red in EVERY run is a real failure, not a flake; it is counted
#   on its own line. Exit 2 = usage error. Exit 130 = interrupted (the partial report is printed).
#
# WHY IT EXISTS. On 2026-10-06 DK-39.3-FORGE's repair gate went red on two tests (a
# 16c-install-onboard.sh row and the dashboard's provision-service cancel+rollback test) and
# DK-44.3-FORGE's on a third (the cancel-during-start concurrency row) at host load 20 on 16
# cores, while CI on the same commits was green. Each asserted on an asynchronous effect right
# after the call that triggers it or after a fixed sleep; PRs #509 and #512 fixed them. The loop
# that found and then proved each fix — run the command N times with K hogs alive, count red and
# green per row — is this script, so the next one is found before a repair round pays for it.
#
# WHAT A "ROW" IS. A line of gate output matching FLAKE_HUNT_FAIL_RE is a red row, one matching
# FLAKE_HUNT_PASS_RE a green one; the matched prefix and any FLAKE_HUNT_TRIM_RE suffix are cut so
# the same row names itself identically in every run. The defaults read the `expect` contract of
# gantry's test/run.sh (`  ok   <desc> (exit 0)` / `  FAIL <desc> (wanted exit 0, got 1) …`);
# a gate that prints neither falls back to ONE row, the whole command, red on a non-zero exit.
#
# NOTHING OUTLIVES IT. A busy-loop hog that survives its script is the failure shape of the
# 2026-08-30 and 2026-09-02 incidents, so every child — each hog, and the gate command with
# everything it starts — runs in its own process group (`set -m`) and is killed and reaped by an
# EXIT/INT/TERM trap on every exit path. Each hog carries FLAKE_HUNT_RUN_ID in its argv (and the
# id is exported to the gate command), so `pgrep -f <id>` lists exactly what one run started.
#
# Canonical source: .claude/templates/test/flake_hunt.sh in the gantry kit; /scaffold-bootstrap
# and /scaffold-update copy it byte-exact into a target's test/ ONLY IF ABSENT, so a local edit
# is never overwritten. Bash 3.2 floor: no associative arrays — the counting is sort/uniq/awk.
set -u

usage() {
    sed -n '3,14p' "$0" | sed 's/^# \{0,1\}//' >&2
    exit 2
}

GATE_CMD=${1:-}
[ -n "$GATE_CMD" ] || usage
N=${2:-8}
K=${3:-$(sysctl -n hw.ncpu 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
case "$N" in (''|*[!0-9]*|0) echo "flake_hunt: N must be a positive integer, got '$N'" >&2; exit 2 ;; esac
case "$K" in (''|*[!0-9]*) echo "flake_hunt: K must be a non-negative integer, got '$K'" >&2; exit 2 ;; esac

FAIL_RE=${FLAKE_HUNT_FAIL_RE:-'^[[:space:]]*FAIL[[:space:]]+'}
PASS_RE=${FLAKE_HUNT_PASS_RE:-'^[[:space:]]*ok[[:space:]]+'}
TRIM_RE=${FLAKE_HUNT_TRIM_RE:-' \((wanted exit|exit) [^)]*\).*$'}
RUN_ID=${FLAKE_HUNT_RUN_ID:-flake-hunt-$$-$(date +%s)}
export FLAKE_HUNT_RUN_ID="$RUN_ID"

WORK=$(mktemp -d "${TMPDIR:-/tmp}/flake-hunt.XXXXXX") || { echo "flake_hunt: mktemp failed" >&2; exit 2; }
HOG_PIDS=""
GATE_PID=""
DONE_RUNS=0
INTERRUPTED=0

# Each child is its own process-group leader, so one `kill -- -<pgid>` reaches a gate command's
# whole tree, and a terminal's Ctrl-C reaches only this script — whose trap then does the killing.
set -m

# _kill_group <pid> — TERM the group <pid> leads, then reap it. Best-effort: an already-gone
# group is the goal state, not an error.
# shellcheck disable=SC2317,SC2329  # called only from cleanup, which only the trap invokes
_kill_group() {
    kill -TERM -- "-$1" 2>/dev/null || kill -TERM "$1" 2>/dev/null || true
    wait "$1" 2>/dev/null || true
}

# shellcheck disable=SC2317,SC2329  # invoked only by the `trap` below, which shellcheck cannot see
cleanup() {
    trap - EXIT INT TERM
    [ -n "$GATE_PID" ] && _kill_group "$GATE_PID"
    GATE_PID=""
    local p
    for p in $HOG_PIDS; do _kill_group "$p"; done
    HOG_PIDS=""
    rm -rf "$WORK" 2>/dev/null || true
}
# shellcheck disable=SC2317,SC2329  # invoked only by the `trap` below
on_signal() {
    INTERRUPTED=1
    report
    cleanup
    exit 130
}
trap cleanup EXIT
trap on_signal INT TERM

# _rows <run-output> <regex> — the row names one run printed under <regex>, sorted, unique.
_rows() {
    grep -E -- "$2" "$1" 2>/dev/null | sed -E -e "s/$2//" -e "s/$TRIM_RE//" | sort -u
}

report() {
    local red_n green_n whole_red whole_green flakes solid
    echo
    if [ "$INTERRUPTED" -eq 1 ]; then
        echo "flake_hunt: INTERRUPTED after $DONE_RUNS of $N run(s) — partial report"
    fi
    [ "$DONE_RUNS" -gt 0 ] || { echo "flake_hunt: no run completed — nothing to report"; return 0; }
    red_n="$WORK/red.count"; green_n="$WORK/green.count"
    cat "$WORK"/red.* 2>/dev/null | sort | uniq -c > "$red_n"
    cat "$WORK"/green.* 2>/dev/null | sort | uniq -c > "$green_n"
    if [ ! -s "$red_n" ] && [ ! -s "$green_n" ]; then
        # No per-row output at all: the whole command is the one row.
        whole_red=$(cat "$WORK"/rc.* 2>/dev/null | grep -cv '^0$')
        whole_green=$((DONE_RUNS - whole_red))
        if [ "$whole_red" -gt 0 ]; then printf '%7d %s\n' "$whole_red" "(whole command)" > "$red_n"; fi
        if [ "$whole_green" -gt 0 ]; then printf '%7d %s\n' "$whole_green" "(whole command)" > "$green_n"; fi
    fi
    # Join red and green counts per row (awk, not bash-4 associative arrays: the 3.2 floor).
    # Keyed on FILENAME, never `FNR == NR`: with no red rows at all the red file is EMPTY, and
    # `FNR == NR` would then read the green file as the red one.
    awk -v n="$DONE_RUNS" -v redf="$red_n" -v flk="$WORK/flakes" -v sld="$WORK/solid" '
        { c = $1; sub(/^[ \t]*[0-9]+ /, ""); }
        FILENAME == redf { red[$0] = c; next }
        { green[$0] = c }
        END {
            for (r in red) {
                g = (r in green) ? green[r] : 0
                if (g > 0) printf "FLAKE  red %d/%d  green %d/%d  %s\n", red[r], n, g, n, r > flk
                else       printf "SOLID  red %d/%d  %s\n", red[r], n, r > sld
            }
        }' "$red_n" "$green_n"
    flakes=0; solid=0
    if [ -s "$WORK/flakes" ]; then sort -k6 "$WORK/flakes"; flakes=$(grep -c . "$WORK/flakes"); fi
    if [ -s "$WORK/solid" ]; then solid=$(grep -c . "$WORK/solid"); fi
    if [ "$solid" -gt 0 ]; then
        echo "flake_hunt: $solid row(s) red in every run they ran — a real failure, not a flake:"
        sed 's/^/  /' "$WORK/solid" | sort
    fi
    if [ "$flakes" -gt 0 ]; then
        echo "flake_hunt: $flakes flaky row(s) in $DONE_RUNS run(s) under $K CPU hog(s) — report only"
    else
        echo "flake_hunt: no flake was seen in $DONE_RUNS run(s) under $K CPU hog(s) — report only"
    fi
}

echo "flake_hunt: $N run(s) of: $GATE_CMD"
echo "flake_hunt: $K busy-loop CPU hog(s) alive for every run (run id $RUN_ID)"
i=0
while [ "$i" -lt "$K" ]; do
    # The hog's $0 carries the run id, so the process table can name it. `nice -n 19` (review
    # nit, 2026-10-06): test/run.sh fans every part out via `xargs -P` (test/run.lib.sh), so this
    # part's own hogs run concurrently with whatever sibling parts the suite dispatched alongside
    # it. Lowest scheduling priority keeps each hog in the run queue (`ps` state R, same as an
    # un-niced hog, so AC1's runnable-process budget is unaffected) while yielding CPU time to any
    # real work a sibling part needs — removing the self-inflicted starvation this ticket exists
    # to detect, not simulate.
    nice -n 19 bash -c 'while :; do :; done' "flake-hunt-hog-$RUN_ID" </dev/null >/dev/null 2>&1 &
    HOG_PIDS="$HOG_PIDS $!"
    i=$((i + 1))
done

run=1
while [ "$run" -le "$N" ]; do
    out="$WORK/out.$run"
    # The gate command runs at the SAME priority as the hogs: nicing only the hogs would hand the
    # gate every CPU slice first and the hunt would stop reproducing the scarcity it exists to
    # find; nicing both keeps hog-vs-gate contention intact while sibling suite parts (priority
    # 0) win over both — the self-inflicted starvation the review named, without blinding the tool.
    nice -n 19 bash -c "$GATE_CMD" </dev/null >"$out" 2>&1 &
    GATE_PID=$!
    wait "$GATE_PID" 2>/dev/null
    rc=$?
    GATE_PID=""
    echo "$rc" > "$WORK/rc.$run"
    _rows "$out" "$FAIL_RE" > "$WORK/red.$run"
    # A row that went red in this run is not also green in it (a retried row prints both).
    _rows "$out" "$PASS_RE" | comm -23 - "$WORK/red.$run" > "$WORK/green.$run"
    DONE_RUNS=$run
    printf 'flake_hunt: run %d/%d exit %d, %d red row(s)\n' "$run" "$N" "$rc" "$(grep -c . "$WORK/red.$run")"
    run=$((run + 1))
done

report
exit 0
