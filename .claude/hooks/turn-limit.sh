#!/usr/bin/env bash
# Session circuit breaker — counts bash tool calls, enforces TURN_LIMIT
# Event: PreToolUse  Matcher: Bash
deny() {
    echo "turn-limit: $1 — failing closed" >&2
    exit 2
}

if ! INPUT=$(cat); then
    deny "could not read hook input"
fi
if ! SESSION=$(printf '%s' "$INPUT" | python3 -c "
import sys, json
d = json.load(sys.stdin)
session = d.get('session_id') if isinstance(d, dict) else None
if not isinstance(session, str) or not session.strip():
    raise ValueError('session_id is required')
print(session)
" 2>/dev/null); then
    deny "could not parse a non-empty session_id"
fi
COUNTER="/tmp/.claude_bash_${SESSION//[^a-zA-Z0-9]/_}"
LIMIT="${TURN_LIMIT:-2000}"
case "$LIMIT" in
    ''|*[!0-9]*) deny "TURN_LIMIT must be a positive integer" ;;
esac
if [ "$LIMIT" -lt 1 ]; then
    deny "TURN_LIMIT must be a positive integer"
fi

# mkdir is the portable atomic primitive available on both macOS and Linux. Hold it across the
# entire read/increment/write/decision transaction so concurrent hooks cannot lose increments.
LOCK="${COUNTER}.lock"
TRIES=0
until mkdir "$LOCK" 2>/dev/null; do
    TRIES=$((TRIES + 1))
    if [ "$TRIES" -ge 500 ]; then
        deny "timed out waiting for the session counter lock"
    fi
    sleep 0.01 || deny "could not wait for the session counter lock"
done
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT

STORED=0
if [ -e "$COUNTER" ]; then
    if ! STORED=$(cat "$COUNTER"); then
        deny "could not read the session counter"
    fi
    case "$STORED" in
        ''|*[!0-9]*) deny "session counter is corrupt" ;;
    esac
fi
COUNT=$((STORED + 1))
umask 077
if ! printf '%s\n' "$COUNT" > "$COUNTER"; then
    deny "could not write the session counter"
fi
WARN=$(( LIMIT / 2 ))
if [ "$COUNT" -ge "$LIMIT" ]; then
    # HEADLESS LANES ONLY (DK-11.8-FORGE): the delivery engine sets TURN_LIMIT_EVENT_FILE so it can
    # re-derive the trip and park the ticket. Unset (every attended or fleet session) = no change.
    EVF="${TURN_LIMIT_EVENT_FILE:-}"
    if [ -n "$EVF" ]; then
        [ -s "$EVF" ] || printf '{"count": %s, "limit": %s, "session_id": "%s"}\n' \
            "$COUNT" "$LIMIT" "${SESSION//[^a-zA-Z0-9_-]/_}" > "$EVF" 2>/dev/null || true
        echo "Circuit breaker: $COUNT bash commands this session (cap: $LIMIT). HEADLESS RUN: no user can confirm. Do not retry or ask; end the turn now and report that the turn-limit breaker tripped. The lane parks the ticket for a human." >&2
    else
        echo "Circuit breaker: $COUNT bash commands this session (cap: $LIMIT). Pause and confirm with the user." >&2
    fi
    exit 2
fi
if [ "$COUNT" -ge "$WARN" ]; then
    echo "Notice: $COUNT/$LIMIT bash commands used this session."
fi
exit 0
