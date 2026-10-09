#!/usr/bin/env bash
# Prove a compose file carries no literal secret (MSGR-1.9): every value in
# every environment: block must be a ${VAR} interpolation (optionally with a
# :- default-empty or :? required-message suffix), and env_file: is refused
# because it would pass every deploy/.env key, MSGR_DOMAIN included, to a
# service. Usage: scripts/ci/compose-no-literal-secrets.sh [compose-file]
# Exits 1 naming each offending line; 0 when clean.
set -euo pipefail
file="${1:-deploy/compose.yml}"
[ -f "$file" ] || { echo "compose-no-literal-secrets: $file not found" >&2; exit 1; }

awk -v file="$file" '
  function indent(s) { match(s, /[^ ]/); return RSTART - 1 }
  /^[ \t]*#/ || /^[ \t]*$/ { next }
  /^[ ]*env_file:/ { printf "%s:%d: env_file is not allowed (pass an explicit environment: map)\n", file, NR; bad = 1; next }
  # MSGR-11.3: YAML allows a block sequence at its parent key'"'"'s own indent, so a
  # `- KEY=...` item at exactly envindent is still inside environment:.
  inenv && (indent($0) < envindent || (indent($0) == envindent && $0 !~ /^[ ]*-([ ]|$)/)) { inenv = 0 }
  inenv {
    if ($0 !~ /^[ ]*-?[ ]*[A-Za-z_][A-Za-z0-9_]*[:=][ ]*\$\{[A-Za-z_][A-Za-z0-9_]*(:-|:\?[^}]*)?\}[ ]*$/) {
      printf "%s:%d: environment value is not a ${VAR} interpolation: %s\n", file, NR, $0; bad = 1
    }
    next
  }
  /^[ ]*environment:[ ]*$/ { inenv = 1; envindent = indent($0); next }
  /^[ ]*environment:/ { printf "%s:%d: inline environment: is not allowed (use a block map)\n", file, NR; bad = 1 }
  END { exit bad }
' "$file" >&2 || { echo "compose-no-literal-secrets: FAIL ($file carries a literal value)" >&2; exit 1; }
echo "compose-no-literal-secrets: ok ($file)"
