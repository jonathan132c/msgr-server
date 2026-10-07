#!/usr/bin/env bash
# Block file writes and bash commands containing common credential patterns
# Matcher: Write|Edit|MultiEdit|NotebookEdit|Bash  Event: PreToolUse
if ! INPUT=$(cat); then
    echo "Credential scan could not read hook input — failing closed." >&2
    exit 2
fi
if ! CONTENT=$(printf '%s' "$INPUT" | python3 -c "
import sys, json
d = json.load(sys.stdin)
if not isinstance(d, dict):
    raise ValueError('hook input is not an object')
tool = d.get('tool_name')
inp = d.get('tool_input')
if not isinstance(tool, str) or not tool or not isinstance(inp, dict):
    raise ValueError('tool name or input is missing or malformed')
fields = {'Bash': 'command', 'Write': 'content', 'Edit': 'new_string',
          'NotebookEdit': 'new_source'}
values = []
if tool in fields:
    field = fields[tool]
    if field not in inp or not isinstance(inp[field], str):
        raise ValueError(f'{tool}.{field} is missing or not a string')
    values.append(inp[field])
elif tool == 'MultiEdit':
    edits = inp.get('edits')
    if not isinstance(edits, list) or not edits:
        raise ValueError('MultiEdit.edits is missing, malformed, or empty')
    for edit in edits:
        if not isinstance(edit, dict) or not isinstance(edit.get('new_string'), str):
            raise ValueError('MultiEdit.edits[].new_string is missing or not a string')
        values.append(edit['new_string'])
elif tool == 'apply_patch':
    names = [name for name in ('patch', 'command', 'input') if name in inp]
    if not names or any(not isinstance(inp[name], str) for name in names):
        raise ValueError('apply_patch payload is missing or not a string')
    values.extend(inp[name] for name in names)
else:
    raise ValueError(f'unsupported tool for credential scan: {tool}')
sys.stdout.write('\n'.join(values))
" 2>/dev/null); then
    echo "Credential scan could not parse hook input — failing closed." >&2
    exit 2
fi
PATTERN='(sk-ant-[a-zA-Z0-9_-]{20,}|sk-proj-[a-zA-Z0-9_-]{20,}|sk-[a-zA-Z0-9]{20,}|AIza[a-zA-Z0-9_-]{35}|gh[opsur]_[a-zA-Z0-9]{36}|github_pat_[a-zA-Z0-9_]{22,}|xox[baprs]-[a-zA-Z0-9-]{10,}|ATATT[A-Za-z0-9_=+-]{20,}|AKIA[A-Z0-9]{16}|-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----)'
if [ -n "$CONTENT" ]; then
    printf '%s\n' "$CONTENT" | grep -qE "$PATTERN" 2>/dev/null
    GREP_RC=${PIPESTATUS[1]}
    if [ "$GREP_RC" -eq 0 ]; then
        echo "Credential pattern detected. Verify no secrets are being written to disk." >&2
        exit 2
    fi
    if [ "$GREP_RC" -ne 1 ]; then
        echo "Credential scan matcher failed — failing closed." >&2
        exit 2
    fi
fi
exit 0
