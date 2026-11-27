"""Prove the narrow native Xcode command shape eligible for two isolated UI lanes.

No CLI claim can opt into this policy. Unknown commands retain their device reservation.
Discovery happens before any registry/queue lock; these are scheduling claims, not a sandbox.
"""
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path

_UUID = re.compile(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\Z')
_VALUES = {'-project', '-workspace', '-scheme', '-destination', '-derivedDataPath', '-resultBundlePath',
           '-parallel-testing-enabled', '-parallel-testing-worker-count',
           '-maximum-concurrent-test-simulator-destinations', '-test-iterations'}
_PACKAGE = ['-disableAutomaticPackageResolution', '-onlyUsePackageVersionsFromResolvedFile',
            '-skipPackageUpdates']
# Simulator clones one UI run may ask for (`-parallel-testing-worker-count`): enough to cut a serial
# 40-minute suite to ~10, few enough that CAPACITY['ui'] admitted lanes cannot flood the host.
MAX_UI_WORKERS = 3
# Per-test retry inside ONE xcodebuild run (`-retry-tests-on-failure -test-iterations N`): a test that fails
# and passes on retry is reported passed, and a never-passing test is red after N tries. Measured on msgr-ios
# 2026-11-01..12: 43% of focused UI gates were red, at least 41% of those reds on a tree that also passed,
# and every red re-ran the whole 25-minute gate. Bounded at 2..3 so a real red costs at most two extra runs
# of ONE test; 1 would be a silent no-op and is refused. Admitted ONLY with `-parallel-testing-enabled YES`:
# the canonical runner (tools/ui-regression/native_fail_fast.py, XCTEST) cancels xcodebuild at the first
# SERIAL `Test Case '…' failed (N seconds).` line, so a serial retry would never run — xcodebuild's parallel
# clones print `Test case '…' failed on 'Clone N …'`, which that regex deliberately does not match
# (pinned by test/native_fail_fast_test.py). Changing either side without the other turns this into a no-op.
MAX_UI_RETRY_ITERATIONS = 3
# Committed tools/ui-regression/runner.py; changing its behavior requires deliberate review.
RUNNER_SHA256 = '3db06cebb97aac9842e6846807a937c1fb4bdf988fb7fcc69816e9a9f327de3f'
RUNNER_HELPERS = {'native_fail_fast.py': '77f1c190160f1fcc2202ec3bb880a5741f5854170ad075cb7a4c2a6263c01f3c', 'process_scope.py': '04af554be339313ba231758ac281f08cd54e11dc89605f4c9788daf2c4f96b7f'}


# Xcode/CoreSimulator discovery runs before admission, up to ~6 times per UI phase. 5 s was a
# candidate cause of host-wide windows of unpinned canonical runs (2026-11-27: MSGR-19.5-IOS,
# 11.191, 17.9 — "UI selection not captured"); the recorded `uiRefusal` decides it next time.
XCRUN_TIMEOUT = 30


def _refused(refusal, error):
    """Record WHY a canonical UI run could not be pinned (receipt key `uiRefusal`)."""
    if isinstance(refusal, list):
        refusal.append(f'{type(error).__name__}: {error}'[:500])


def _xcrun(args, env):
    done = subprocess.run(['/usr/bin/xcrun', *args], env=env, capture_output=True,
                          text=True, timeout=XCRUN_TIMEOUT, check=False)
    if done.returncode:
        raise ValueError('Xcode discovery failed')
    return done.stdout.strip()


def _native(argv, env):
    found = shutil.which(argv[0], path=env.get('PATH'))
    if not found:
        raise ValueError('executable unavailable')
    executable = Path(found).resolve(strict=True)
    args = argv[1:]
    if executable == Path('/usr/bin/xcrun') and args[:1] == ['xcodebuild']:
        args = args[1:]
    elif executable.name != 'xcodebuild':
        raise ValueError('not direct Xcode')
    native = Path(_xcrun(['--find', 'xcodebuild'], env)).resolve(strict=True)
    if executable not in (native, Path('/usr/bin/xcodebuild'), Path('/usr/bin/xcrun')):
        raise ValueError('not native Xcode')
    return str(native), args


def _options(args):
    values, selectors = {}, []
    i, actions = 0, 0
    while i < len(args):
        word = args[i]
        if word == 'test-without-building':
            actions += 1
            i += 1
            continue
        if word in _PACKAGE:
            i += 1
            continue
        if word == '-quiet' or re.fullmatch(r'-(?:only|skip)-testing:[\w./-]+', word):
            selectors.append(word)
            i += 1
            continue
        if word == '-retry-tests-on-failure':
            if word in selectors:
                raise ValueError('duplicate Xcode option')
            selectors.append(word)  # a bare flag; re-emitted with the selectors so the pinned argv keeps it
            i += 1
            continue
        if word not in _VALUES or word in values or i + 1 >= len(args):
            raise ValueError('unknown/duplicate Xcode option')
        if args[i + 1].startswith('-'):
            raise ValueError('option used as an option value')
        values[word] = args[i + 1]
        i += 2
    required = {'-scheme', '-destination', '-derivedDataPath', '-resultBundlePath'}
    if (actions != 1 or len({'-project', '-workspace'} & values.keys()) != 1
            or not required <= values.keys() or not all(values.values())):
        raise ValueError('missing isolation options')
    parallel = values.setdefault('-parallel-testing-enabled', 'NO')
    workers = values.get('-parallel-testing-worker-count')
    if parallel not in ('NO', 'YES'):
        raise ValueError('unknown parallel-testing value')
    if parallel == 'NO' and workers is not None:
        raise ValueError('worker count without parallel testing')
    if parallel == 'YES' and not (workers and re.fullmatch(r'[0-9]+', workers) and 1 <= int(workers) <= MAX_UI_WORKERS):
        raise ValueError('parallel testing needs a worker count of 1..%d' % MAX_UI_WORKERS)
    if values.get('-maximum-concurrent-test-simulator-destinations', '1') != '1':
        raise ValueError('multiple simulators requested')
    retry, iterations = '-retry-tests-on-failure' in selectors, values.get('-test-iterations')
    if retry != (iterations is not None):
        raise ValueError('per-test retry needs both -retry-tests-on-failure and -test-iterations')
    if retry and not (re.fullmatch(r'[1-9][0-9]*', iterations) and 2 <= int(iterations) <= MAX_UI_RETRY_ITERATIONS):
        raise ValueError('per-test retry needs -test-iterations of 2..%d' % MAX_UI_RETRY_ITERATIONS)
    if retry and parallel != 'YES':
        raise ValueError('per-test retry needs parallel clones; the serial runner cancels at the first failure')
    return values, selectors


def _device(destination, env):
    parts = [p.strip().split('=', 1) for p in destination.split(',')]
    if any(len(p) != 2 for p in parts) or len({p[0] for p in parts}) != len(parts):
        raise ValueError('malformed simulator destination')
    fields = dict(parts)
    if fields.get('platform') != 'iOS Simulator':
        raise ValueError('not an iOS simulator')
    if set(fields) not in ({'platform', 'id'}, {'platform', 'name', 'OS'}):
        raise ValueError('ambiguous simulator destination')
    if 'id' in fields and not _UUID.fullmatch(fields['id']):
        raise ValueError('invalid simulator ID')
    if 'OS' in fields and not re.fullmatch(r'\d+(?:\.\d+){1,2}', fields['OS']):
        raise ValueError('unversioned simulator name')
    devices = json.loads(_xcrun(['simctl', 'list', 'devices', 'available', '--json'], env))['devices']
    matches = []
    for runtime, rows in devices.items():
        if not runtime.startswith('com.apple.CoreSimulator.SimRuntime.iOS-'):
            continue
        for dev in rows:
            if not dev.get('isAvailable') or not _UUID.fullmatch(dev.get('udid', '')):
                continue
            if 'id' in fields:
                match = dev['udid'].lower() == fields['id'].lower()
            else:
                version = runtime.rsplit('iOS-', 1)[-1].replace('-', '.')
                match = version == fields['OS'] and dev.get('name') == fields['name']
            if match:
                matches.append(dev['udid'].upper())
    if len(matches) != 1:
        raise ValueError('simulator not uniquely available')
    return matches[0]


def _prepare_native(argv, cwd, workspace, env, refusal=None):
    """Return (pinned argv, claim) or the original argv and None, conservatively."""
    original = list(argv)
    if argv and Path(argv[0]).name == 'gradlew':
        from test_ui_android import prepare_android
        return prepare_android(argv, cwd, workspace, env)
    if not argv or Path(argv[0]).name not in ('xcodebuild', 'xcrun'):
        return original, None
    try:
        native, args = _native(original, env)
        values, selectors = _options(args)
        root = Path(workspace).resolve(strict=True)
        container = '-workspace' if '-workspace' in values else '-project'
        project = (Path(cwd) / values[container]).resolve()
        paths = [(Path(cwd) / values[k]).resolve() for k in ('-derivedDataPath', '-resultBundlePath')]
        if any(p == root or root not in p.parents for p in [project, *paths]):
            raise ValueError('artifact/project escapes workspace')
        device = _device(values['-destination'], env)
        values.update({'-destination': f'platform=iOS Simulator,id={device}',
                       container: str(project), '-derivedDataPath': str(paths[0]),
                       '-resultBundlePath': str(paths[1]),
                       '-maximum-concurrent-test-simulator-destinations': '1'})
        pinned = [native, 'test-without-building']
        for key, value in values.items():
            pinned.extend([key, value])
        return [*pinned, *selectors, *_PACKAGE], {
            'version': 1, 'device': device, 'workspace': str(root), 'paths': list(map(str, paths))}
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as e:
        _refused(refusal, e)
        return original, None


def _physical(root, path, existing=True):
    path = Path(path).absolute()
    current = root
    for part in path.relative_to(root).parts:
        current /= part
        if current.is_symlink():
            raise ValueError('UI adapter path contains a symlink')
    resolved = path.resolve(strict=existing)
    if path != resolved or root not in resolved.parents:
        raise ValueError('UI adapter path is aliased or outside its workspace')
    return resolved


def _make_ui(argv, cwd, workspace, env):
    """Expand only a transparent execution target; never invoke make, even with -n."""
    if Path(cwd).resolve() != Path(workspace).resolve() or argv[1:2] != ['uitest-run']:
        raise ValueError('UI make target is not a standalone execution phase')
    if any(env.get(k) for k in ('MAKEFLAGS', 'MAKEFILES', 'MAKEOVERRIDES')):
        raise ValueError('UI make invocation has ambient make options')
    allowed = {'SIMULATOR', 'IOS_VERSION', 'DESTINATION', 'DERIVED_DATA', 'UITEST_RESULT',
               'UI_TEST_MODE', 'XCODE_TEST_FLAGS', 'XCODE_PACKAGE_FLAGS', 'UITEST_ARGS'}
    overrides = {}
    for arg in argv[2:]:
        key, sep, value = arg.partition('=')
        if not sep or key not in allowed or key in overrides:
            raise ValueError('unsupported UI make override')
        overrides[key] = value
    root = Path(workspace).resolve(strict=True)
    path = _physical(root, root / 'Makefile')
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
            raise ValueError('UI makefile is not a regular file')
        raw = stream.read(131073)
    if len(raw) > 131072:
        raise ValueError('UI makefile exceeds discovery bound')
    source = raw.decode('utf-8')
    lines = re.sub(r'\\\r?\n[ \t]*', ' ', source).splitlines()
    variables, recipe, target = {}, [], False
    for line in lines:
        if line.startswith('.') and not line.startswith('.PHONY:'):
            raise ValueError('unsupported UI make special target')
        if re.match(r'\s*(?:-?include|sinclude|define|override|export|unexport|ifeq|ifneq|ifdef|ifndef|else|endif)\b', line):
            raise ValueError('UI makefile has dynamic directives')
        if line.startswith('\t'):
            if target:
                recipe.append(line.strip())
            continue
        if line.strip() and not line.lstrip().startswith('#'):
            target = bool(re.fullmatch(r'uitest-run:\s*', line))
        if line.startswith('uitest-run:') and not target:
            raise ValueError('UI execution target has dependencies')
        header = re.match(r'([^:=]+):(?![=])', line)
        if header:
            if '$' in header[1]:
                raise ValueError('UI makefile has computed target names')
            if 'uitest-run' in header[1].split() and not re.fullmatch(r'uitest-run:\s*', line):
                raise ValueError('UI make target has another rule or prerequisites')
            if re.search(r'\b(?:' + '|'.join(sorted(allowed)) + r')\s*[:+?!]?=', line[header.end():]):
                raise ValueError('UI make target has target-specific variables')
        if not line.lstrip().startswith('#') and re.search(r'\$\((?:shell|eval|file|guile)\b', line):
            raise ValueError('UI makefile has parse-time expressions')
        assignment = re.fullmatch(r'([A-Z][A-Z0-9_]*)\s*(\?=|=|:=)\s*(.*)', line)
        if re.match(r'(?:' + '|'.join(sorted(allowed)) + r')\b', line.lstrip()) and not assignment:
            raise ValueError('UI make variable uses an unsupported assignment')
        if assignment and assignment[1] in allowed:
            if assignment[2] == ':=':
                raise ValueError('UI make immediate expansion is unsupported')
            if assignment[1] in variables:
                raise ValueError('UI make variable has multiple definitions')
            variables[assignment[1]] = (assignment[2], assignment[3])
    if len(recipe) != 1:
        raise ValueError('UI execution target is not one transparent command')

    def expand(value, seen=()):
        def replace(match):
            key = match[1]
            if key not in allowed or key in seen or len(seen) > 12:
                raise ValueError('UI make expansion is ambiguous')
            op, default = variables.get(key, ('?=', ''))
            raw = overrides.get(key, env.get(key, default) if op == '?=' else default)
            return expand(raw, (*seen, key))
        answer = re.sub(r'\$\(([A-Z][A-Z0-9_]*)\)', replace, value)
        if '$' in answer or '`' in answer:
            raise ValueError('UI make expression is not a literal variable')
        return answer
    expanded = shlex.split(expand(recipe[0]))
    if expanded[:2] != ['python3', 'scripts/ci/ui-tests.py']:
        raise ValueError('UI make target is not the canonical selection adapter')
    return expanded


def prepare_ui(argv, cwd, workspace, env, refusal=None):
    """Pin direct native commands or the exact canonical selector adapter. `refusal` (a list) collects
    why a canonical-runner invocation could not be pinned; every other refusal stays silent."""
    original = list(argv)
    if argv == ['make', 'ui-full']:
        from test_ui_full import prepare
        return prepare(argv, cwd, workspace, env)
    if argv and Path(argv[0]).name == 'make' and argv[1:2] == ['uitest-run']:
        # Execute the validated adapter directly: make's opaque outer reservation used
        # both build units for the entire UI suite and starved unrelated host checks.
        expanded = _make_ui(argv, cwd, workspace, env)
        pinned, claim = prepare_ui(expanded, cwd, workspace, env, refusal)
        if claim is None:
            raise ValueError('UI make target requires a canonical isolated native test command')
        return pinned, claim
    if not argv or not re.fullmatch(r'python3(?:\.\d+)?', Path(argv[0]).name):
        return _prepare_native(original, cwd, workspace, env)
    if not (len(argv) > 1 and str(argv[1]).endswith('ci/ui-tests.py')):
        refusal = None  # not the canonical runner: an expected refusal, nothing to explain
    native_why = []  # merged into `refusal` only if the whole preparation fails: a full producer's
    try:             # inner `xcodebuild test` is refused by _prepare_native and still pins as v4
        root = Path(workspace).resolve(strict=True)
        cwd = Path(cwd).resolve(strict=True)
        if cwd != root or len(argv) < 7 or argv[2:3] != ['--mode'] or argv[3] not in ('focused', 'full'):
            raise ValueError('unsupported UI adapter invocation')
        separator = 4
        receipt_arg = '.build/ui-selection.json'
        if argv[4:5] == ['--receipt']:
            if argv[5:6] not in (['.build/ui-selection.json'], ['build/ui-selection.json']):
                raise ValueError('unsupported UI receipt path')
            receipt_arg, separator = argv[5], 6
        if argv[separator:separator + 1] != ['--'] or not argv[separator + 1:]:
            raise ValueError('unsupported UI adapter options')
        # The interpreter must be the controller's physical runtime, outside the project.
        search = os.pathsep.join(str(cwd / p) if not Path(p).is_absolute() else p
                                 for p in env.get('PATH', os.defpath).split(os.pathsep))
        operand = str(cwd / argv[0]) if os.sep in argv[0] else argv[0]
        binary = Path(shutil.which(operand, path=search) or '').resolve(strict=True)
        if binary != Path(sys.executable).resolve(strict=True) or root in binary.parents:
            raise ValueError('UI adapter interpreter is not the controller runtime')
        script = _physical(root, cwd / argv[1])
        if script.relative_to(root).as_posix() not in ('scripts/ci/ui-tests.py', 'Scripts/ci/ui-tests.py'):
            raise ValueError('unknown UI adapter installation path')
        with script.open('rb') as stream:
            source = stream.read(131073)
        if hashlib.sha256(source).hexdigest() != RUNNER_SHA256:
            raise ValueError('UI adapter differs from its committed canonical source')
        helper_binding = {}
        for name, expected in RUNNER_HELPERS.items():
            helper = _physical(root, script.with_name(name))
            with helper.open('rb') as stream:
                data = stream.read(131073)
            if len(data) > 131072 or hashlib.sha256(data).hexdigest() != expected:
                raise ValueError('UI adapter helper differs from canonical source')
            helper_binding[str(helper)] = expected
        inner = argv[separator + 1:]
        name = Path(inner[0]).name
        if name not in ('xcodebuild', 'xcrun', 'gradlew'):
            raise ValueError('UI adapter must invoke one direct native command')
        policy = _physical(root, script.with_name('ui-policy.json'))
        with policy.open('rb') as stream:
            data = stream.read(131073)
        if len(data) > 131072 or json.loads(data).get('kind') != ('gradle' if name == 'gradlew' else 'xcode'):
            raise ValueError('UI adapter policy differs from the native command kind')
        receipt = _physical(root, root / receipt_arg, existing=False)
        pinned, native = _prepare_native(inner, cwd, root, env, native_why)
        if native is None:
            # A full build-and-test producer is verifiable but cannot share UI capacity.
            executable, args = _native(inner, env)
            if (argv[3] != 'full' or args.count('test') != 1
                    or any(a.startswith(('-only-testing', '-skip-testing')) for a in args)):
                raise ValueError('UI adapter native command is not an unfiltered full test')
            pinned = [executable, *args]
        binding = dict(script=str(script), script_sha256=RUNNER_SHA256, python=str(binary),
                       policy=str(policy), policy_sha256=hashlib.sha256(data).hexdigest(), receipt=str(receipt),
                       helpers=helper_binding)
        # The fixed selection receipt is shared: reserve the entire workspace, including
        # against direct native jobs. Old readers reject V3 and retain device exclusivity.
        claim = (dict(version=3, kind='canonical-ui-runner', scope='workspace', workspace=str(root),
                      device=native['device'], paths=[str(root)], native=native, wrapper=binding)
                 if native else dict(version=4, kind='exclusive-canonical-ui-runner',
                                     scope='workspace', workspace=str(root), paths=[str(root)], wrapper=binding))
        options = ['--receipt', receipt_arg] if separator == 6 else []
        return [str(binary), str(script), '--mode', argv[3], *options, '--', *pinned], claim
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError, UnicodeError,
            subprocess.SubprocessError) as e:
        if isinstance(refusal, list):
            refusal.extend(native_why)
        _refused(refusal, e)
        return original, None


def verify_ui(argv, cwd, workspace, env, claim):
    if claim.get('version') in (3, 4):
        why = []
        pinned, current = prepare_ui(claim.get('sourceArgv', argv) or [], cwd, workspace, env, why)
        if current is None or pinned != argv or current != claim:
            raise ValueError('UI adapter reservation differs from current code/policy/output paths'
                             + (': ' + '; '.join(why) if why else ''))
    elif claim.get('version') == 2:
        from test_ui_android import verify_android
        verify_android(argv, cwd, workspace, env, claim)


def selection_snapshot(ui, run_id):
    """Copy only this producer's bounded canonical receipt while admission is still held."""
    wrapper = (ui or {}).get('wrapper') or {}
    path = wrapper.get('receipt')
    if not path:
        return None
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                return None
            raw = stream.read(1048577)
        if len(raw) > 1048576:
            return None
        data = json.loads(raw)
        if (data.get('lifecycleRunId') != run_id
                or data.get('runnerSha256') != wrapper.get('script_sha256')
                or data.get('policySha256') != wrapper.get('policy_sha256')):
            return None
        return data
    except (OSError, ValueError, TypeError, AttributeError):
        return None
