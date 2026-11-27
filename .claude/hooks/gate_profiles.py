"""Explicit local/CI gate variants. Never infer command equivalence or rewrite argv."""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
from pathlib import Path


class ProfileError(ValueError):
    """Invalid or incomplete declared execution authority."""


def unique_keys(pairs):
    doc = {}
    for key, value in pairs:
        if key in doc:
            raise ProfileError(f'duplicate plan key: {key}')
        doc[key] = value
    return doc


def rows(value, where):
    if not isinstance(value, list) or not value:
        raise ProfileError(f'{where}: phases must be a non-empty list')
    seen = set()
    for row in value:
        # optional row keys the engine's gate_plan.load_plan validates: resource (DK-68.2), inputs (gate_scope),
        # paths/focus (ADR 0058) and suite (narrow gate mode)
        if (not isinstance(row, dict)
                or set(row) - {'resource', 'inputs', 'paths', 'focus', 'suite'} != {'name', 'kind', 'argv', 'cwd'}):
            raise ProfileError(f'{where}: phase requires exactly name, kind, argv, cwd '
                               '(optionally resource, inputs, paths, focus, suite)')
        name, kind, argv, cwd = (row[key] for key in ('name', 'kind', 'argv', 'cwd'))
        if (not isinstance(name, str) or not name.strip() or '\0' in name
                or name.lower() in seen or kind not in ('setup', 'check', 'test')):
            raise ProfileError(f'{where}: invalid, duplicate or empty phase name/kind')
        if (not isinstance(argv, list) or not argv
                or not all(isinstance(a, str) and '\0' not in a for a in argv) or not argv[0]):
            raise ProfileError(f'{where}: argv must be a non-empty string list without NUL')
        if (not isinstance(cwd, str) or not cwd or '\0' in cwd
                or Path(cwd).is_absolute() or '..' in Path(cwd).parts):
            raise ProfileError(f'{where}: cwd must stay inside the workspace')
        seen.add(name.lower())
    return value


def read_plan(path):
    raw = path.read_bytes()
    doc = json.loads(raw, object_pairs_hook=unique_keys)
    if not isinstance(doc, dict) or type(doc.get('version')) is not int or doc['version'] != 1:
        raise ProfileError('gate plan version must be integer 1')
    source = doc.get('ciWorkflow', '.github/workflows/claude-quality-gate.yml')
    if not isinstance(source, str) or not re.fullmatch(r'\.github/workflows/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.ya?ml', source):
        raise ProfileError('ciWorkflow must name one workflow inside .github/workflows')
    local = rows(doc.get('phases'), 'local')
    profiles = doc.get('ciProfiles')
    if profiles is not None:
        if not isinstance(profiles, dict) or set(profiles) != {'pull_request', 'default'}:
            raise ProfileError('ciProfiles must explicitly declare pull_request and default')
        required = {p['name']: p['kind'] for p in local if p['kind'] != 'setup'}
        identities = []
        for name, profile in profiles.items():
            if (not isinstance(profile, dict) or set(profile) != {'reason', 'phases'}
                    or not isinstance(profile['reason'], str) or not profile['reason'].strip()):
                raise ProfileError(f'{name}: CI profile requires a reason and phases')
            declared = rows(profile['phases'], name)
            identity = {p['name']: p['kind'] for p in declared}
            if any(identity.get(key) != kind for key, kind in required.items()):
                raise ProfileError(f'{name}: CI profile omits or changes a required local phase kind')
            identities.append(identity)
        if identities[0] != identities[1]:
            raise ProfileError('CI profiles must declare identical phase names and kinds')
    return raw, local, profiles


def workflow_file(root):
    raw, _local, _profiles = read_plan(root / '.claude/gate-plan.json')
    name = json.loads(raw).get('ciWorkflow', '.github/workflows/claude-quality-gate.yml')
    path = (root / name).resolve()
    path.relative_to(root.resolve())
    return path


def execute(root, name, profile, event, check):
    path = root / '.claude/gate-plan.json'
    raw, local, profiles = read_plan(path)
    code, lines = check(root)
    if code:
        raise ProfileError('; '.join(lines))
    selected = 'local'
    plan = local
    if profile == 'ci':
        if profiles is None:
            raise ProfileError('explicit CI profiles are required for --profile ci')
        selected = 'pull_request' if event == 'pull_request' else 'default'
        plan = profiles[selected]['phases']
    matches = [p for p in plan if p['name'] == name]
    if len(matches) != 1:
        raise ProfileError(f'unknown phase: {name}')
    phase = matches[0]
    cwd = (root / phase['cwd']).resolve(strict=True)
    cwd.relative_to(root)
    if path.read_bytes() != raw:
        raise ProfileError('gate plan changed before execution')
    evidence = dict(phase=name, profile=selected, event=event, cwd=phase['cwd'],
                    planSha256=hashlib.sha256(raw).hexdigest(),
                    argvSha256=hashlib.sha256(json.dumps(phase['argv']).encode()).hexdigest())
    print(json.dumps({**evidence, 'execution': 'started'}), flush=True)
    # Explicit bash argv in a reviewed profile stays explicit; no implicit shell or interpolation.
    result = subprocess.run(phase['argv'], cwd=cwd, check=False)
    code = result.returncode if result.returncode >= 0 else 128 - result.returncode
    print(json.dumps({**evidence, 'exitCode': code, 'execution': 'completed'}), flush=True)
    return code
