"""Execute the transparent SOTP full-UI recipe under one exclusive lifecycle owner.

This is an execution adapter, not a shared-UI admission claim. Unknown Make shapes
refuse instead of executing a shell or treating a successful opaque target as UI proof.
"""
import hashlib
import json
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path


def recipe(root, env):
    from test_ui import _physical
    path = _physical(root, root / 'Makefile')
    source = path.read_bytes()
    if len(source) > 131072:
        raise ValueError('full UI Makefile exceeds discovery bound')
    variables, targets, target, definition = {}, {}, None, False
    for line in source.decode().splitlines():
        if re.match(r'\s*(?:-?include|sinclude|override|export|unexport|ifeq|ifneq|ifdef|ifndef|else|endif)\b', line):
            raise ValueError('conditional full UI Makefile is unsupported')
        if line.startswith('define '):
            definition = True
        if definition:
            if line == 'endef':
                definition = False
            continue
        if line.startswith('\t'):
            if target:
                targets[target][1].append(line.strip())
            continue
        target = None
        match = re.fullmatch(r'(SIM_NAME|SIM_DEST)\s*(\?=|=)\s*(.*)', line)
        if match:
            if match[1] in variables:
                raise ValueError('ambiguous full UI make variable')
            variables[match[1]] = (match[2], match[3])
        if re.match(r'(?:SIM_NAME|SIM_DEST)\b', line) and not match:
            raise ValueError('unsupported full UI make variable assignment')
        header = re.fullmatch(r'(ui-full|xcodeproj):\s*(.*)', line)
        if header:
            target = header[1]
            if target in targets:
                raise ValueError('duplicate full UI make rule')
            targets[target] = (header[2], [])
        elif re.match(r'[^#\s].*:', line) and re.search(r'\b(?:ui-full|xcodeproj)\b', line) and not line.startswith('.PHONY:'):
            raise ValueError('ambiguous full UI make rule')
    if targets.get('xcodeproj') != ('', ['xcodegen generate']):
        raise ValueError('full UI requires the explicit xcodegen preparation rule')
    deps, commands = targets.get('ui-full', ('', []))
    if deps != 'xcodeproj' or len(commands) != 2 or commands[0] != 'rm -rf build/ui-full.xcresult':
        raise ValueError('full UI target is not the supported preparation/cleanup/runner recipe')

    def expand(value, seen=()):
        def replace(match):
            key = match[1]
            if key not in variables or key in seen:
                raise ValueError('unknown or recursive full UI make variable')
            op, default = variables[key]
            return expand(env.get(key, default) if op == '?=' else default, (*seen, key))
        value = re.sub(r'\$\(([A-Z_]+)\)', replace, value)
        if '$' in value or '`' in value:
            raise ValueError('full UI recipe contains a nonliteral expression')
        return value

    argv = shlex.split(expand(commands[1]))
    if argv[:7] != ['python3', 'Scripts/ci/ui-tests.py', '--mode', 'full', '--receipt',
                   'build/ui-selection.json', '--']:
        raise ValueError('full UI target must execute the canonical full selector')
    return argv, hashlib.sha256(source).hexdigest()


def prepare(argv, cwd, workspace, env):
    from test_ui import _physical, prepare_ui
    root = Path(workspace).resolve(strict=True)
    if Path(cwd).resolve() != root or argv != ['make', 'ui-full']:
        raise ValueError('unsupported full UI make invocation')
    if any(env.get(k) for k in ('MAKEFLAGS', 'MAKEFILES', 'MAKEOVERRIDES')):
        raise ValueError('full UI make invocation has ambient options')
    expanded, make_hash = recipe(root, env)
    pinned, claim = prepare_ui(expanded, cwd, workspace, env)
    if claim is None:
        raise ValueError('full UI requires a canonical native producer')
    cleanup = _physical(root, root / 'build/ui-full.xcresult', existing=False)
    tool = shutil.which('xcodegen', path=env.get('PATH'))
    if not tool:
        raise ValueError('full UI project generator is unavailable')
    generator = Path(tool).resolve(strict=True)
    if root in generator.parents:
        raise ValueError('full UI project generator must be outside the workspace')
    payload = dict(argv=pinned, generator=str(generator), cleanup=str(cleanup),
                   workspace=str(root), wrapper=claim['wrapper'])
    # Version 4 is intentionally unknown to testq's sharing policy: the recipe builds
    # and tests, so it keeps the entire device/build reservation.
    claim = {**claim, 'version': 4, 'kind': 'exclusive-canonical-ui-runner',
             'sourceArgv': argv, 'makeSha256': make_hash}
    return [str(Path(sys.executable).resolve()), str(Path(__file__).resolve()),
            json.dumps(payload, sort_keys=True)], claim


def run(payload):
    from test_ui import RUNNER_HELPERS, RUNNER_SHA256, _physical
    root = Path(payload['workspace']).resolve(strict=True)
    done = subprocess.run([payload['generator'], 'generate'], cwd=root, check=False)
    if done.returncode:
        return done.returncode
    # The prerequisite can write files. Revalidate the canonical code immediately
    # before execution, never accept a receipt the prerequisite left behind.
    wrapper = payload['wrapper']
    sources = {wrapper['script']: RUNNER_SHA256, wrapper['policy']: wrapper['policy_sha256'],
               **{str(Path(wrapper['script']).with_name(n)): h for n, h in RUNNER_HELPERS.items()}}
    for path, expected in sources.items():
        if hashlib.sha256(_physical(root, Path(path)).read_bytes()).hexdigest() != expected:
            raise ValueError('full UI producer changed during project preparation')
    cleanup = _physical(root, Path(payload['cleanup']), existing=False)
    if cleanup.exists():
        shutil.rmtree(cleanup)
    return subprocess.run(payload['argv'], cwd=root, check=False).returncode


if __name__ == '__main__':
    try:
        sys.exit(run(json.loads(sys.argv[1])))
    except (OSError, ValueError, KeyError, TypeError) as error:
        print('full UI producer refused: ' + str(error), file=sys.stderr)
        sys.exit(125)
