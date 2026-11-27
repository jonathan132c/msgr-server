#!/usr/bin/env bash
# Kit-only PreToolUse / Bash admission rail; main session passes, agent execution fails closed.
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
python3 "$DIR/build_queue_guard.py"
rc=$?
[ "$rc" -eq 0 ] && exit 0
echo "build-queue-guard: execution refused or helper unavailable (rc=$rc)" >&2
exit 2
