"""Shared execution policy, independent of output compression and model relays."""
import os
import re
import shlex
from pathlib import Path


def queue_seconds(env=None):
    try:
        return max(1, min(7200, int((os.environ if env is None else env).get('TESTQ_RESOURCE_WAIT_MAX', '7200'))))
    except ValueError:
        return 7200


def npm_setup(argv):
    """Only direct, bounded npm ci options; scripts and other npm commands stay opaque."""
    return (len(argv) >= 2 and os.path.basename(argv[0]) == 'npm' and argv[1] == 'ci'
            and all(arg in {'--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund'}
                    for arg in argv[2:]))


def resource_for(argv, default=None):
    # Opaque gate scripts are explicitly admitted by the engine. Native commands inside a shell
    # also take capacity; this parser only schedules, it never changes permission approval.
    if npm_setup(argv) and '--ignore-scripts' in argv:
        return 'build'
    if _git_read(argv):
        return default   # a git read never boots a device, whatever path (androidTest/…) it names
    text = ' '.join(str(a) for a in argv).lower()
    if argv and os.path.basename(argv[0]) in ('gradle', 'gradlew'):
        # Compiling instrumentation sources does not boot a device. A mixed invocation
        # retains exclusivity when any task actually executes instrumentation tests.
        return 'build' if _gradle_build(argv) else 'device'
    if re.search(r'androidtest|connected\w*test|\bemulator\b|\bsimctl\b|\bappium\b', text):
        return 'device'
    if 'xcodebuild' in text and re.search(r'\btest(?:-without-building)?\b', text):
        return 'device'
    if re.search(r'\b(?:gradlew?|xcodebuild|swift)\b', text):
        return 'build'
    return default


MOBILE_MARKERS = ('Package.swift', 'project.yml', 'gradlew', 'build.gradle', 'build.gradle.kts',
                  'settings.gradle', 'settings.gradle.kts')


def mobile_workspace(workspace):
    """A workspace that can boot a simulator or emulator: SwiftPM/xcodegen or Gradle at its root."""
    root = Path(workspace)
    if any((root / name).is_file() for name in MOBILE_MARKERS):
        return True
    return any(next(root.glob(pattern), None) is not None
               for pattern in ('*.xcodeproj', '*.xcworkspace', 'xcode/*.xcodeproj', 'xcode/*.xcworkspace'))


def direct_build(argv, *, cwd=None, workspace=None, root=None, env=None):
    """Positive admission proof; opaque wrappers and unfamiliar task names stay exclusive."""
    if not argv:
        return False
    if npm_setup(argv):
        return '--ignore-scripts' in argv
    name = os.path.basename(argv[0])
    if name == 'swift':
        return argv[1:2] in (['build'], ['test'])
    if name == 'xcodebuild':
        return ('build-for-testing' in argv[1:] or 'build' in argv[1:]) and resource_for(argv) == 'build'
    if name in ('gradle', 'gradlew'):
        return resource_for(argv) == 'build'
    if cwd is None or workspace is None:
        return False
    from test_host import host_policy
    return bool(host_policy(argv, cwd, workspace, env=env, root=root))


# Lint tools that read sources and never boot a simulator or emulator. Agents are told to reserve the
# device for every opaque command, so without this a `swiftformat --lint` took ALL UI units and
# waited out a whole UI suite (164 such runs on 2026-11-19 alone).
HOST_TOOLS = frozenset({'swiftformat', 'swiftlint', 'ktlint'})
_SHELL_GLUE = frozenset({'echo', 'tail', 'head', 'grep', 'cat', 'wc', 'true'})
# Git verbs that only inspect history/trees (`--output=` or an index refresh may write a file, but
# nothing here touches a device). Lane briefs route `git show`/`git log` through the wrapper with
# --resource device; in a mobile worktree that held the whole UI pool, and MSGR-4.30-IOS's conflict
# resolve queued behind a UI suite until it gave up (2026-11-25). Scheduling only, never permission.
GIT_READS = frozenset({'show', 'log', 'diff', 'blame', 'rev-parse', 'rev-list', 'ls-files', 'status',
                       'merge-base', 'cat-file'})


def _git_read(argv):
    """`git [-C DIR | --no-pager | --no-optional-locks]... <GIT_READS verb> ...`; any other global
    option (`-c` can install a pager or external diff) keeps the reservation."""
    if not argv or os.path.basename(argv[0]) != 'git':
        return False
    i = 1
    while i < len(argv) and argv[i] in ('-C', '--no-pager', '--no-optional-locks'):
        i += 2 if argv[i] == '-C' else 1
    return i < len(argv) and argv[i] in GIT_READS


def _shell_commands(script):
    """The simple commands of an `sh -c` script (env-assignment prefixes dropped), or None when it
    cannot be read safely: command/process substitution, or quoting shlex cannot parse."""
    if '$(' in script or '`' in script or '<(' in script:
        return None
    out = []
    for seg in re.split(r'&&|\|\||[;|&\n]', re.sub(r'\d*>&\d+', ' ', script)):
        try:
            words = shlex.split(seg)
        except ValueError:
            return None
        while words and re.fullmatch(r'[A-Za-z_]\w*=.*', words[0]):
            words = words[1:]
        if words:
            out.append(words)
    return out


def host_tool(argv):
    """A direct HOST_TOOLS run, or `sh -c` whose every command is one (plus output glue).
    No substitution, no unknown command: anything unparsable keeps its reservation."""
    if not argv:
        return False
    name = os.path.basename(argv[0])
    if name in HOST_TOOLS or _git_read(argv):
        return True
    if name not in ('bash', 'sh', 'zsh') or len(argv) != 3 or argv[1] != '-c':
        return False
    commands = _shell_commands(argv[2])
    if not commands:
        return False
    heads = [os.path.basename(c[0]) for c in commands]
    return (any(h in HOST_TOOLS for h in heads)
            and all(h in HOST_TOOLS or h in _SHELL_GLUE for h in heads))


# A subagent runs TARGETED checks only (implement/repair prompts have always said so; nothing
# enforced it). The whole-repo gate and the full UI suite are the lane's own, phase-by-phase step:
# run by hand they are one opaque device reservation holding the whole UI pool for an hour or more
# — 2026-11-19, a repair agent's `make gate` (MSGR-22.4-IOS) and hand `ui-tests.py --mode full`
# runs (MSGR-9.5-IOS, MSGR-11.160-IOS) stalled every UI lane on the host.
WHOLE_GATE_TARGETS = frozenset({'gate', 'ui-full'})
_UNTARGETED_TEXT = (re.compile(r'\bg?make\b[^;&|\n]*\b(?:gate|ui-full)\b(?![-\w])'),
                    re.compile(r'UI_TEST_MODE=full|ui-tests\.py[^;&|\n]*--mode[= ]full'))


def untargeted_run(argv):
    """Why `argv` is a whole-gate or full-UI-suite run (a sentence), or None for a targeted one."""
    if not argv:
        return None
    name = os.path.basename(argv[0])
    args = argv[1:]
    if name in ('bash', 'sh', 'zsh') and len(argv) >= 3 and args[0] == '-c':
        commands = _shell_commands(argv[2])
        if commands is None:  # unreadable script: judge its raw text instead
            return ('a shell script that runs the whole-repo gate or the full UI suite'
                    if any(rx.search(argv[2]) for rx in _UNTARGETED_TEXT) else None)
        return next((why for c in commands if (why := untargeted_run(c))), None)
    if name in ('make', 'gmake'):
        hit = next((a for a in args if a in WHOLE_GATE_TARGETS), None)
        if hit:
            return f'`make {hit}` runs the ' + ('full UI suite' if hit == 'ui-full' else 'whole-repo gate')
        if 'UI_TEST_MODE=full' in args:
            return '`UI_TEST_MODE=full` runs the full UI suite'
        return None
    if re.fullmatch(r'python3?(?:\.\d+)?', name) and args and os.path.basename(args[0]) == 'ui-tests.py':
        rest = args[1:]
        mode = next((rest[i + 1] for i, a in enumerate(rest[:-1]) if a == '--mode'),
                    next((a.split('=', 1)[1] for a in rest if a.startswith('--mode=')), None))
        return '`ui-tests.py --mode full` runs the full UI suite' if mode == 'full' else None
    if name == 'xcrun' and args[:1] == ['xcodebuild']:
        name, args = 'xcodebuild', args[1:]
    if name == 'xcodebuild':
        if (any(a in ('test', 'test-without-building') for a in args)
                and not any(a.startswith('-only-testing') for a in args)):
            return '`xcodebuild test` with no `-only-testing:` filter runs the whole test plan'
        return None
    if name in ('gradle', 'gradlew'):
        device = [a for a in args if not a.startswith('-')
                  and re.search(r'(?:^connected\w*|AndroidTest)$', a.rsplit(':', 1)[-1])]
        if device and not any(a.startswith('-Pandroid.testInstrumentationRunnerArguments.') for a in args):
            return (f'`{device[0]}` with no `-Pandroid.testInstrumentationRunnerArguments.class=` '
                    'filter runs the whole instrumented suite')
    return None


def native_compile(argv):
    """A provable native compile — the `build` pool. Everything else that holds a `build`
    reservation (unit tests, lint, host suites, tool installs aside) is the `test` pool."""
    if not argv:
        return False
    if npm_setup(argv):
        return True
    name = os.path.basename(argv[0])
    if name == 'swift':
        return argv[1:2] == ['build']
    if name == 'xcodebuild':
        return 'build-for-testing' in argv[1:] or 'build' in argv[1:]
    if name in ('gradle', 'gradlew'):
        return any(re.fullmatch(r':?(?:[\w.-]+:)*(?:clean|build|assemble\w*|compile\w*)', a)
                   for a in argv[1:])
    return False


_IOS = re.compile(r'\b(?:xcodebuild|simctl|xcrun)\b|ios simulator')
_ANDROID = re.compile(r'\b(?:gradlew?|adb|emulator)\b|androidtest|connected\w*(?:test|check)')


def device_platform(argv):
    """'ios' or 'android' when the command names exactly one platform's tooling, else None (it may
    boot either). Scheduling only: a misread overlaps two runs, it never grants a permission."""
    text = ' '.join(str(a) for a in argv).lower()
    ios, android = bool(_IOS.search(text)), bool(_ANDROID.search(text))
    return 'ios' if ios and not android else 'android' if android and not ios else None


def pool_for(resource, argv, host=False):
    """The queue pool a reservation draws from; device work draws from its platform's pool."""
    if resource == 'device':
        return device_platform(argv)
    if resource != 'build':
        return None
    return 'test' if host or not native_compile(argv) else 'build'


def _gradle_build(argv):
    """Recognize build/host-test tasks; unknown plugins and device aggregates stay exclusive."""
    tasks, i = [], 1
    while i < len(argv):
        arg = argv[i]
        if arg in ('--tests', '--max-workers', '--console'):
            if i + 1 >= len(argv):
                return False
            if arg == '--console' and argv[i + 1] not in ('plain', 'auto', 'rich', 'verbose'):
                return False
            i += 2
            continue
        if arg.startswith('--console='):
            if arg.split('=', 1)[1] not in ('plain', 'auto', 'rich', 'verbose'):
                return False
            i += 1
            continue
        if arg.startswith('--max-workers=') or arg in (
                '--continue', '--no-daemon', '--stacktrace', '--info', '--offline', '--rerun-tasks',
                '-q', '--quiet'):
            i += 1
            continue
        if arg.startswith('-P'):
            # -P<name>[=<value>] project property: never a task. The name must be a property
            # name and the value a conservative charset; an absolute or '..' path, a detached
            # value or any shell metacharacter fails closed to an exclusive run.
            name, _, value = arg[2:].partition('=')
            if not re.fullmatch(r'[A-Za-z][\w.-]*', name) or not re.fullmatch(r'[\w./:@+,-]*', value):
                return False
            if value.startswith('/') or '..' in value:
                return False
            i += 1
            continue
        if not re.fullmatch(r':?(?:[\w.-]+:)*[\w-]+', arg):
            return False
        task = arg.rsplit(':', 1)[-1]
        # detekt*/ktlint* are static analysis; connected*/*AndroidTest/managed-device tasks still fail here.
        if not re.fullmatch(r'clean|build|check|test|(?:assemble|compile|lint|detekt|ktlint)\w*|test\w*UnitTest',
                            task):
            return False
        tasks.append(task)
        i += 1
    return bool(tasks)


def bounded_command(argv, env):
    """A fixed per-build budget; preserves tighter caller limits and rejects ambiguous values."""
    argv, env = list(argv), dict(env)
    # System property covers Gradle launched by shell scripts too. Explicit CLI limits are
    # normalized for direct invocations, since Gradle gives those precedence over properties.
    # NEVER A REUSED DAEMON: one that predates the run is outside the owned tree, so the stall
    # rule cannot see its CPU (another build's daemon used to count, masking a deadlock).
    options = re.sub(r'(?:^|\s)-Dorg\.gradle\.(?:workers\.max|daemon)=\S+', '', env.get('GRADLE_OPTS', ''))
    env['GRADLE_OPTS'] = options.strip() + ' -Dorg.gradle.workers.max=4 -Dorg.gradle.daemon=false'
    direct = argv and os.path.basename(argv[0]) in ('gradle', 'gradlew')
    if not direct:
        # Never rewrite shell source. Reject a visible CLI override the property cannot cap.
        text = ' '.join(str(a) for a in argv)
        if re.search(r'(?:^|[\s/])gradlew?(?:\s|$)', text) and re.search(r'(?:^|\s)--daemon(?:\s|$)', text):
            raise ValueError('Gradle --daemon defeats owned single-use execution')
        for arg in argv:
            tokens = shlex.split(arg) if '--max-workers' in arg else []
            for i, token in enumerate(tokens):
                if token == '--max-workers' or token.startswith('--max-workers='):
                    value = token.split('=', 1)[1] if '=' in token else tokens[i + 1] if i + 1 < len(tokens) else ''
                    if not value.isdecimal() or not 1 <= int(value) <= 4:
                        raise ValueError('shell Gradle --max-workers must be an explicit integer from 1 to 4')
    if direct:
        limit, cleaned, i = 4, [], 0
        while i < len(argv):
            a = argv[i]
            if a in ('--daemon', '--no-daemon'):
                i += 1
                continue
            if a == '--max-workers' or a.startswith('--max-workers='):
                value = a.split('=', 1)[1] if '=' in a else argv[i + 1]
                limit = min(limit, max(1, int(value)))
                i += 1 if '=' in a else 2
                continue
            cleaned.append(a)
            i += 1
        argv = [*cleaned, '--no-daemon', f'--max-workers={limit}']
    return argv, env
