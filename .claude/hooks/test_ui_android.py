"""Conservative Android managed-device scheduling contract, not artifact sandboxing.

All UI capacity and the entire workspace remain reserved. Only a second build lane is
released. Current configuration (including dirty/untracked files) is checked before queueing
and again before execution; unknown layouts/commands retain the legacy device reservation.
"""
import hashlib
import json
import os
import re
from pathlib import Path

_SHARDS = '-Pandroid.experimental.androidTest.numManagedDeviceShards=1'
_FLAGS = {'--console=plain', '--no-daemon', '--stacktrace', '--info', '--offline', '--rerun-tasks'}
_CUSTOM = re.compile(
    r'\b(?:includeBuild|includeFlat|buildSrc|build-logic)\b|'
    r'\b(?:buildDir|projectDir|setBuildDir|setProjectDir)\b|'
    r'\bbuildDirectory\s*(?:=|\.(?:set|value|convention|fileValue)\s*\()|'
    r'\bapply\s*(?:\(\s*from\s*[:=]|\s+from\s*:)|'
    r'\b(?:apply|from)\s*(?:\(|:|=)\s*[\'"]|'
    r'\b(?:outputDirectory|destinationDirectory|destinationDir)\s*(?:=|\.set\s*\()')
_SKIP = {'.git', '.gradle', 'node_modules', '.idea', '.cxx', '.kotlin', 'build'}


def _digest(argv):
    return hashlib.sha256(json.dumps(argv, separators=(',', ':')).encode()).hexdigest()


def _options(args):
    tasks, flags, workers, seen = [], [], 4, set()
    i = 0
    while i < len(args):
        arg = args[i]
        key = arg.split('=', 1)[0]
        if key in seen:
            raise ValueError('duplicate Gradle option')
        seen.add(key)
        if arg in _FLAGS:
            flags.append(arg)
        elif arg in ('--no-parallel', _SHARDS):
            pass
        elif key == '--max-workers':
            if '=' in arg:
                value = arg.split('=', 1)[1]
            else:
                i += 1
                value = args[i]
            if not re.fullmatch('[1-4]', value):
                raise ValueError('unbounded Gradle workers')
            workers = int(value)
        elif re.fullmatch(r'-Pandroid\.testInstrumentationRunnerArguments\.(?:class|package)='
                          r'[A-Za-z_$][\w.$#,*-]*', arg):
            flags.append(arg)
        elif re.fullmatch(r':?(?:[A-Za-z_][\w-]*:)*[A-Za-z_]\w*AndroidTest', arg):
            task = arg.rsplit(':', 1)[-1]
            if re.search(r'connected|group|allDevices', task, re.I):
                raise ValueError('aggregate/connected task')
            tasks.append(arg)
        else:
            raise ValueError('unknown Gradle option/task')
        i += 1
    if len(tasks) != 1:
        raise ValueError('exactly one managed-device task required')
    return [*tasks, *flags, '--no-parallel', f'--max-workers={workers}', _SHARDS], tasks[0]


def _configuration(root, env, wrapper, task):
    import pwd
    account_home = Path(pwd.getpwuid(os.getuid()).pw_dir).resolve(strict=True)
    if env.get('GRADLE_USER_HOME'):
        home = Path(env['GRADLE_USER_HOME'])
    else:
        if Path(env.get('HOME', '')).resolve() != account_home:
            raise ValueError('ambiguous JVM account home')
        home = account_home / '.gradle'
    if not home.is_absolute() or home.resolve() != home:
        raise ValueError('noncanonical Gradle home')
    if any((home / p).exists() for p in ('init.gradle', 'init.gradle.kts')):
        raise ValueError('global Gradle initialization')
    if (home / 'init.d').exists() and any((home / 'init.d').iterdir()):
        raise ValueError('global Gradle initialization directory')
    if any(k.startswith('ORG_GRADLE_PROJECT_') for k in env):
        raise ValueError('environment project properties')
    if any(re.search(r'org\.gradle\.project\.|(?:gradle\.user|user)\.home|(?:^|\s)-(?:I|p|c|b)(?:\s|$)|init\.script',
                     env.get(k, '')) for k in ('GRADLE_OPTS', 'JAVA_OPTS', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'JDK_JAVA_OPTIONS')):
        raise ValueError('external Gradle configuration')
    digest = hashlib.sha256(wrapper.read_bytes())
    managed, count, total = False, 0, 0
    def unreadable(error):
        raise error

    for directory, dirs, files in os.walk(root, followlinks=False, onerror=unreadable):
        parent = Path(directory)
        if any((parent / name).is_symlink() for name in dirs):
            raise ValueError('symlinked project directory')
        if any(name in dirs for name in ('buildSrc', 'build-logic')):
            raise ValueError('custom build logic')
        dirs[:] = sorted(name for name in dirs if name not in _SKIP)
        for name in sorted(files):
            path = parent / name
            relevant = (name.endswith(('.gradle', '.gradle.kts')) or
                        name in ('gradle.properties', 'gradle-wrapper.properties') or name.endswith('.toml'))
            if not relevant:
                continue
            if path.is_symlink() or path.resolve(strict=True) != path:
                raise ValueError('symlinked project configuration')
            data = path.read_bytes()
            count, total = count + 1, total + len(data)
            if count > 500 or total > 4_000_000:
                raise ValueError('configuration scan bound exceeded')
            content = data.decode('utf-8')
            if _CUSTOM.search(content):
                raise ValueError('custom/external build layout')
            # The named device must occur in the current Android DSL; no guessed group names.
            device = task.rsplit(':', 1)[-1].split('DebugAndroidTest')[0]
            managed |= bool(device and re.search(
                r'\bcreate\s*\(\s*[\'"]' + re.escape(device) + r'[\'"]\s*\)', content)
                and 'managedDevices' in content)
            digest.update(str(path.relative_to(root)).encode() + b'\0' + data + b'\0')
    properties = home / 'gradle.properties'
    if properties.exists():
        data = properties.read_bytes()
        if re.search(r'init|project|buildDir|buildDirectory', data.decode('utf-8'), re.I):
            raise ValueError('custom global Gradle properties')
        digest.update(data)
    if not managed or not (root / 'settings.gradle.kts').is_file() and not (root / 'settings.gradle').is_file():
        raise ValueError('managed device not established in conventional project')
    return digest.hexdigest()


def prepare_android(argv, cwd, workspace, env):
    original = list(argv)
    try:
        root = Path(workspace).resolve(strict=True)
        if Path(cwd).resolve(strict=True) != root or Path(argv[0]).name != 'gradlew':
            raise ValueError('not a direct root Gradle wrapper')
        wrapper = root / argv[0]
        if (wrapper.is_symlink() or wrapper.resolve(strict=True) != root / 'gradlew'
                or not wrapper.is_file() or not os.access(wrapper, os.X_OK)):
            raise ValueError('nonlocal wrapper')
        options, task = _options(argv[1:])
        pinned = [str(root / 'gradlew'), *options]
        config = _configuration(root, env, wrapper, task)
        return pinned, dict(version=2, kind='android-managed', device='android-managed-global',
                            scope='workspace', workspace=str(root), paths=[str(root)],
                            argv_sha256=_digest(pinned), config_sha256=config)
    except (OSError, ValueError, TypeError, IndexError, UnicodeError, ImportError, KeyError):
        return original, None


def verify_android(argv, cwd, workspace, env, claim):
    pinned, actual = prepare_android(argv or [], cwd, workspace, env)
    if actual is None or pinned != argv or actual != claim:
        raise ValueError('Android UI reservation does not match actual argv/current configuration')
