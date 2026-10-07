#!/usr/bin/env bash
# git-action-guard — deny protected-branch pushes/merges, history rewrites, and
# persistence mechanisms for SUBAGENTS (stdin agent_type present); the main
# session (agent_type absent/empty) always passes. Engine entrypoints
# (ship.py / merge.py / autofix.py) stay allowed.
# Event: PreToolUse  Matcher: Bash
# Thin wrapper: all logic lives in git_action_guard.py (stdlib-only, no writes).
# The rc-mapping below is the fail-closed proof — a missing or crashed helper
# BLOCKS (exit 2) instead of falling open (a bare exec would surface 126/127,
# which Claude Code treats as non-blocking).
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 "$DIR/git_action_guard.py"
rc=$?
[ "$rc" -eq 0 ] && exit 0
[ "$rc" -eq 2 ] && exit 2
echo "git-action-guard: helper unavailable or crashed (rc=$rc) — failing closed" >&2
exit 2
