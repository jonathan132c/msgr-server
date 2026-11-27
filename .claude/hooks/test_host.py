"""Positive host-command declarations; unknown interpreters retain device admission.

The committed canonical kit owns the explicit inventory. An older checkout can use it
only after repository lineage, paths and the command's own argument contract are proved.
This schedules cooperative project tests; it is not an operating-system sandbox.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

CONTRACT = '.claude/host-test-contract.json'
RUNTIME = '.claude/hooks/test_host.py'
MARKER = 'GANTRY_TEST_HOST_POLICY'


def _root():
    for parent in Path(__file__).resolve().parents:
        if (parent / 'AGENTS.md').is_file() and (parent / '.claude/settings.json').is_file():
            return parent
    raise ValueError('canonical host contract root unavailable')


def _git(root, *args, env=None):
    selected = {k: v for k, v in (os.environ if env is None else env).items()
                if not k.startswith('GIT_')}
    selected.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_TERMINAL_PROMPT='0')
    tool = shutil.which('git', path=selected.get('PATH'))
    if not tool or Path(root).resolve() in Path(tool).resolve().parents:
        raise ValueError('native metadata reader unavailable')
    done = subprocess.run([tool, '--no-pager', '-c', 'core.fsmonitor=false',
                           '-c', 'core.hooksPath=' + os.devnull, '-C', str(root), *args],
                          env=selected, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          timeout=5, check=False)
    if done.returncode:
        raise ValueError('host contract Git metadata unavailable')
    return done.stdout


def _slug(value):
    match = re.fullmatch(r'(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([\w.-]+/[\w.-]+?)(?:\.git)?/?', value)
    return match[1].lower() if match else None


def _checkout(root, policy, env):
    if Path(_git(root, 'rev-parse', '--show-toplevel', env=env).decode().strip()).resolve() != root:
        raise ValueError('host workspace is not the checkout root')
    if _slug(_git(root, 'config', '--get', 'remote.origin.url', env=env).decode().strip()) != policy['repository']:
        raise ValueError('host workspace repository differs')
    _git(root, 'merge-base', '--is-ancestor', policy['ancestor'], 'HEAD', env=env)


def _relative(value):
    return (isinstance(value, str) and bool(value) and '\\' not in value
            and not Path(value).is_absolute() and all(p not in ('', '.', '..') for p in value.split('/')))


def _unique(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError('duplicate host contract key')
        value[key] = item
    return value


def _read(root):
    raw = (root / CONTRACT).read_bytes()
    if len(raw) > 131072:
        raise ValueError('host contract exceeds its bounded inventory')
    value = json.loads(raw, object_pairs_hook=_unique)
    if (not isinstance(value, dict) or set(value) != {
            'version', 'repository', 'ancestor', 'python', 'node', 'shell', 'quality', 'npm'}
            or type(value['version']) is not int or value['version'] != 1 or not isinstance(value['repository'], str)
            or not re.fullmatch(r'[\w.-]+/[\w.-]+', value['repository'])
            or not isinstance(value['ancestor'], str)
            or not re.fullmatch(r'[a-f0-9]{40}|[a-f0-9]{64}', value['ancestor'])):
        raise ValueError('unsupported host command contract')
    for key in ('python', 'node', 'shell'):
        paths = value[key]
        if not isinstance(paths, list) or any(not _relative(p) for p in paths) or len(set(paths)) != len(paths):
            raise ValueError('host entries must be explicit relative paths')
    quality = value['quality']
    if (not isinstance(quality, dict) or set(quality) != {'path', 'checks'} or not _relative(quality['path'])
            or not isinstance(quality['checks'], list) or not quality['checks']
            or any(not isinstance(v, str) or not re.fullmatch(r'[a-z][a-z-]*', v) for v in quality['checks'])
            or not isinstance(value['npm'], dict)
            or any(not isinstance(k, str) or not isinstance(v, str) for k, v in value['npm'].items())):
        raise ValueError('invalid host command arguments')
    return value, raw


def _file(base, path):
    path = Path(path)
    absolute = path.absolute()
    resolved = path.resolve(strict=True)
    if absolute != resolved or not resolved.is_file() or base not in resolved.parents:
        raise ValueError('host entrypoint is aliased or escapes its checkout')
    relative = resolved.relative_to(base)
    current = base
    for part in relative.parts:
        current /= part
        if current.is_symlink():
            raise ValueError('host entrypoint symlink')
    return relative.as_posix()


def _tool(word, name, env, cwd, roots):
    search = os.pathsep.join(str(cwd / p) if not Path(p).is_absolute() else p
                             for p in env.get('PATH', os.defpath).split(os.pathsep))
    operand = str(cwd / word) if os.sep in word or (os.altsep and os.altsep in word) else word
    found = shutil.which(operand, path=search)
    expected = shutil.which(name, path=search)
    if not found or not expected:
        return False
    resolved = Path(found).resolve()
    return (resolved == Path(expected).resolve()
            and all(resolved != root and root not in resolved.parents for root in roots))


def _quality(args, cwd, workspace, checks):
    seen = set()
    while args:
        key, *args = args
        if key in seen or key not in ('--root', '--only', '--require', '--json'):
            return False
        seen.add(key)
        if key == '--json':
            continue
        if not args:
            return False
        value, *args = args
        if key == '--root':
            if (cwd / value).resolve() != workspace:
                return False
        elif not value or any(v not in checks for v in value.split(',')):
            return False
    return True


def _suite(args, engine):
    # Known host runners only interpret literal selectors and their own bounded options.
    from test_lifecycle import gate_workers
    flags = {'--serial', '--list'} | ({'--print-j', '--print-order'} if engine else set())
    values = {'-j'} | ({'--shard'} if engine else {'-x', '--exclude'})
    seen = set()
    while args:
        word, *args = args
        if word in flags:
            if word in seen:
                return False
            seen.add(word)
        elif word in values:
            if word in seen or not args:
                return False
            seen.add(word)
            value, *args = args
            if word == '-j':
                if not value.isdecimal() or not 1 <= int(value) <= gate_workers():
                    return False
            elif word == '--shard':
                match = re.fullmatch(r'([1-9][0-9]*)/([1-9][0-9]*)', value)
                if not match or int(match[1]) > int(match[2]):
                    return False
            elif not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', value):
                return False
        elif not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', word):
            return False
    return True


def _git_diff(argv):
    """Closed metadata shape; never admit aliases, user config, output files or helpers."""
    args = list(argv[1:])
    prefix = ['--no-pager', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + os.devnull]
    if args[:len(prefix)] == prefix:
        args = args[len(prefix):]
    if not args or args.pop(0) != 'diff':
        return False
    paths = False
    for word in args:
        if paths:
            if not word or word.startswith(':'):
                return False
        elif word == '--':
            paths = True
        elif word in {'--cached', '--stat', '--numstat', '--name-only', '--name-status', '--check',
                      '--no-ext-diff', '--no-textconv', '--ignore-submodules=all'}:
            continue
        elif not re.fullmatch(r'HEAD(?:[~^][0-9]*)?|[a-f0-9]{7,64}', word):
            return False
    return True


def _test_selectors(args, cwd, workspace):
    if not args:
        return False
    for word in args:
        if not re.fullmatch(r'test/(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_.-]+\.test\.tsx?', word):
            return False
        if _file(workspace, cwd / word) != 'dashboard/' + word:
            return False
    return True


def prepare_host(argv, cwd, env):
    """Execute authenticated metadata without helpers, and npx through the owned npm script."""
    argv, env = list(argv), dict(env)
    search = os.pathsep.join(str(Path(cwd) / p) if not Path(p).is_absolute() else p
                             for p in env.get('PATH', os.defpath).split(os.pathsep))
    if _git_diff(argv):
        args = argv[1:]
        if args[0] == '--no-pager':
            args = args[5:]
        binary = shutil.which('git', path=search)
        if not binary:
            raise ValueError('native Git disappeared before preparation')
        argv = [str(Path(binary).resolve()), '--no-pager',
                '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + os.devnull,
                'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=all', *args[1:]]
        env = {k: v for k, v in env.items() if not k.startswith('GIT_')}
        env.update(GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=os.devnull, GIT_OPTIONAL_LOCKS='0')
    elif argv[1:3] == ['vitest', 'run']:
        binary = shutil.which('npm', path=search)
        if not binary:
            raise ValueError('npm disappeared before preparation')
        argv = [binary, 'run', 'test', '--', *argv[3:]]
    return argv, env


def host_policy(argv, cwd, workspace, env=None, root=None):
    """Return an authenticated policy digest, or None; never infer from test filenames."""
    env = dict(os.environ if env is None else env)
    try:
        root = Path(root).resolve(strict=True) if root is not None else _root()
        _file(root, root / CONTRACT)
        _file(root, root / RUNTIME)
        policy, raw = _read(root)
        cwd_raw = Path(cwd).absolute()
        cwd = cwd_raw.resolve(strict=True)
        work_raw = (cwd / workspace).absolute()
        workspace = work_raw.resolve(strict=True)
        if cwd != cwd_raw or workspace != work_raw or not (cwd == workspace or workspace in cwd.parents):
            return None
        if not argv or not all(isinstance(a, str) and a for a in argv):
            return None
        accepted = False
        metadata = _git_diff(argv) and _tool(argv[0], 'git', env, cwd, (root, workspace))
        if metadata:
            accepted = True
        elif len(argv) >= 2 and _tool(argv[0], 'python3', env, cwd, (root, workspace)):
            path = cwd / argv[1]
            try:
                rel = _file(workspace, path)
                source_root = workspace
            except ValueError:
                rel = _file(root, path)
                source_root = root
                if rel != policy['quality']['path']:
                    return None
            if rel in policy['python']:
                accepted = argv[2:] in ([], ['-q'], ['-v'])
            elif rel == policy['quality']['path']:
                accepted = (_quality(argv[2:], cwd, workspace, policy['quality']['checks'])
                            and (source_root == workspace or '--root' in argv[2:]))
        elif len(argv) == 2 and _tool(argv[0], 'node', env, cwd, (root, workspace)):
            accepted = _file(workspace, cwd / argv[1]) in policy['node']
        elif len(argv) >= 2 and _tool(argv[0], 'bash', env, cwd, (root, workspace)):
            rel = _file(workspace, cwd / argv[1])
            accepted = rel in policy['shell'] and _suite(argv[2:], rel.endswith('/selftest.sh'))
        elif ((len(argv) >= 3 and _tool(argv[0], 'npm', env, cwd, (root, workspace))
               and argv[1] == 'run') or
              (len(argv) >= 4 and _tool(argv[0], 'npx', env, cwd, (root, workspace))
               and _tool('npm', 'npm', env, cwd, (root, workspace)) and argv[1:3] == ['vitest', 'run'])):
            _file(workspace, workspace / 'dashboard/package.json')
            package = json.loads((workspace / 'dashboard/package.json').read_text())
            scripts = package.get('scripts', {})
            npx = argv[1:3] == ['vitest', 'run']
            name, tail = ('test', argv[3:]) if npx else (argv[2], argv[3:])
            selectors = tail if npx else tail[1:] if tail[:1] == ['--'] else []
            selected = name == 'test' and _test_selectors(selectors, cwd, workspace)
            accepted = (cwd == workspace / 'dashboard' and name in policy['npm']
                        and ((not npx and not tail) or selected)
                        and all(scripts.get(name) == command for name, command in policy['npm'].items())
                        and not any(prefix + name in scripts for name in policy['npm']
                                    for prefix in ('pre', 'post')))
        if not accepted:
            return None
        # Both declarations and classifier bytes must be committed canonical inputs.
        classifier = Path(__file__).read_bytes()
        if classifier != (root / RUNTIME).read_bytes():
            return None
        entries = _git(root, 'ls-tree', '-rz', 'HEAD', '--', CONTRACT, RUNTIME, env=env)
        proved = set()
        for entry in entries.split(b'\0'):
            if not entry:
                continue
            meta, name = entry.split(b'\t', 1)
            mode, kind, digest = meta.split()
            rel = os.fsdecode(name)
            if kind != b'blob' or mode == b'120000' or rel not in (CONTRACT, RUNTIME):
                return None
            data = (root / rel).read_bytes()
            if data != (raw if rel == CONTRACT else classifier):
                return None
            blob = b'blob ' + str(len(data)).encode() + b'\0' + data
            actual = hashlib.sha256(blob) if len(digest) == 64 else hashlib.sha1(blob)
            if actual.hexdigest() != digest.decode() or (root / rel).is_symlink():
                return None
            proved.add(rel)
        if proved != {CONTRACT, RUNTIME}:
            return None
        _checkout(root, policy, env)
        if workspace != root and not metadata:
            _checkout(workspace, policy, env)
        return hashlib.sha256(raw + classifier).hexdigest()
    except (OSError, ValueError, TypeError, KeyError, AttributeError, ImportError, subprocess.SubprocessError):
        return None
