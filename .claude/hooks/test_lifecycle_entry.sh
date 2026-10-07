#!/usr/bin/env bash
# Source in a shell entrypoint before starting work. The owned probe authenticates
# the run record and process ancestry; an environment marker alone never bypasses.
test_lifecycle_entry() {
    local workspace="$1" mode="$2" phase="$3" timeout="$4" script="$5"
    shift 5
    local supervisor="$workspace/.claude/hooks/test_lifecycle.py"
    if ! command -v python3 >/dev/null 2>&1 || [ ! -r "$supervisor" ]; then
        echo "$phase: lifecycle supervisor unavailable" >&2
        exit 125
    fi
    if python3 "$supervisor" owned --workspace "$workspace" --mode "$mode" --phase "$phase"; then
        return 0
    fi
    exec python3 "$supervisor" run --workspace "$workspace" --mode "$mode" \
        --phase "$phase" --timeout "$timeout" --admission -- bash "$script" "$@"
}

# A fan-out already owns its parts. Authenticate ancestry, not an environment bit,
# before avoiding another supervisor per part (direct parts still acquire an owner).
test_lifecycle_covers() {
    local workspace="$1" phase="$2"
    python3 - "$workspace" "$phase" <<'PYOWNED'
import os
import sys
sys.path.insert(0, os.path.join(sys.argv[1], ".claude", "hooks"))
from test_lifecycle import authenticated, canonical_workspace, root_dir
record = authenticated(root_dir(), os.environ.get("GANTRY_TEST_RUN"),
                       canonical_workspace(sys.argv[1]))
sys.exit(0 if record and record["mode"] == "read" and record["phase"] == sys.argv[2] else 1)
PYOWNED
}
