"""Recognize only an owned, kernel-identified ADB server from the configured SDK, and recover
AGP's ownerless managed-device counter only under its Java-compatible kernel lock."""
from __future__ import annotations

import ctypes
import fcntl
import os
import re
import stat
import subprocess
from pathlib import Path
from typing import Any

from test_lifecycle_process import kernel_argv, kernel_executable
from test_lifecycle_state import alive

SERVER_ARGS = ['adb', '-L', 'tcp:5037', 'fork-server', 'server', '--reply-fd']


def _property_value(value: str) -> str:
    # Android local.properties uses Java escaping (not shell expansion).
    if re.search(r'\\(?![\\ :!=#])', value):
        raise ValueError('unsupported SDK property escape')
    return re.sub(r'\\([\\ :!=#])', r'\1', value)


def configured_adb(workspace: str) -> Path | None:
    candidates = [os.environ[key] for key in ('ANDROID_HOME', 'ANDROID_SDK_ROOT')
                  if key in os.environ]
    properties = Path(workspace) / 'local.properties'
    if properties.exists() or properties.is_symlink():
        found = []
        for line in properties.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith(('#', '!')):
                continue
            match = re.fullmatch(r'sdk\.dir\s*[:=]\s*(.*)', line)
            if match:
                found.append(_property_value(match[1]))
            elif re.match(r'sdk[.\\\s]', line):
                raise ValueError('ambiguous SDK property')
        if len(found) > 1:
            raise ValueError('duplicate SDK property')
        candidates.extend(found)
    if not candidates or any(not value or not Path(value).is_absolute() for value in candidates):
        return None
    roots = {Path(value).resolve(strict=True) for value in candidates}
    if len(roots) != 1:
        return None
    expected = (roots.pop() / 'platform-tools/adb').resolve(strict=True)
    return expected if expected.is_file() else None


def managed_adb_helper(who: dict[str, Any], owned: dict[int, dict[str, Any]],
                       workspace: str) -> dict[str, Any] | None:
    try:
        pid = who.get('pid')
        if type(pid) is not int or pid <= 0 or owned.get(pid) != who or not alive(who):
            return None
        expected = configured_adb(workspace)
        executable = kernel_executable(pid)
        argv = kernel_argv(pid)
        if (expected is None or executable is None or executable.resolve(strict=True) != expected
                or not isinstance(argv, list) or len(argv) != 7 or argv[:6] != SERVER_ARGS
                or not re.fullmatch(r'[1-9][0-9]*', argv[6]) or not alive(who)):
            return None
        return {'pid': pid, 'start': who['start'], 'kind': 'android-adb',
                'executable': str(expected)}
    except (OSError, ValueError, TypeError, AttributeError, KeyError, ctypes.ArgumentError):
        return None


# An interrupted managed-device run can leave MDLockCount positive after every JVM and emulator
# has exited; AGP then polls forever without starting a test. Never clear a live reservation.
CONSUMER = re.compile(r'(?:^|/)(?:java|gradle|gradlew|emulator|qemu-system-[\w-]+)$', re.I)
EMULATOR = re.compile(r'(?:^|/)(?:emulator|qemu-system-[\w-]+)$', re.I)


def process_commands() -> list[str]:
    # Executable paths, never argv: our own parent's argv names the Gradle task. Any JVM, idle
    # daemons included, is conservatively a consumer.
    return subprocess.run(['ps', '-axo', 'comm='], capture_output=True, text=True,
                          timeout=15, check=True).stdout.splitlines()


def managed_command(argv: list[str]) -> bool:
    return any(re.fullmatch(r':?(?:[\w-]+:)*\w+AndroidTest', str(arg)) for arg in argv)


def _private_file(path: Path, flags: int) -> int:
    if path.resolve() != path:
        raise ValueError('managed-device accounting path is symlinked')
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        os.close(fd)
        raise ValueError('managed-device accounting is not a safe user-owned regular file')
    return fd


def prepare_managed_devices(argv: list[str], env: dict[str, str]) -> bool:
    """Reset a stale positive counter to 0; True only when it was rewritten."""
    if not managed_command(argv):
        return False
    if env.get('ANDROID_AVD_HOME'):
        avds = Path(env['ANDROID_AVD_HOME'])
    elif env.get('ANDROID_USER_HOME'):
        avds = Path(env['ANDROID_USER_HOME']) / 'avd'
    elif env.get('ANDROID_SDK_HOME') or env.get('ANDROID_PREFS_ROOT'):
        return False  # legacy/custom locations have no proven accounting path
    else:
        avds = Path.home() / '.android/avd'
    if not avds.is_absolute():
        return False
    counter = avds / 'gradle-managed/active_gradle_devices'
    if not counter.exists() and not counter.is_symlink():
        return False
    lock_fd = _private_file(counter.parent / 'active_gradle_devices.lock', os.O_CREAT | os.O_RDWR)
    try:
        # Java's FileChannel lock is a POSIX record lock, NOT flock. Keep this inode permanently.
        try:
            fcntl.lockf(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        with os.fdopen(_private_file(counter, os.O_RDWR), 'r+') as stream:
            match = re.fullmatch(r'MDLockCount ([0-9]{1,10})', stream.read(128))
            if not match:
                raise ValueError('unrecognized managed-device counter; refusing recovery')
            if int(match[1]) == 0 or any(CONSUMER.search(line.strip()) for line in process_commands()):
                return False
            # A JVM starting after ps cannot reserve a device until this lock releases.
            stream.seek(0)
            stream.write('MDLockCount 0')
            stream.truncate()
            stream.flush()
            os.fsync(stream.fileno())
            return True
    finally:
        os.close(lock_fd)


def device_lock_wait(argv: list[str], owned: dict[int, dict[str, Any]]) -> bool:
    """An owned JVM parked in AGP's device lock, with no emulator alive to release it."""
    if not managed_command(argv):
        return False
    try:
        if any(EMULATOR.search(line.strip()) for line in process_commands()):
            return False  # another active device can legitimately hold the capacity
    except (OSError, subprocess.SubprocessError):
        return False
    for who in owned.values():
        try:
            if not who or not alive(who):
                continue
            executable = kernel_executable(who['pid'])
            if executable is None or executable.name != 'java':
                continue
            done = subprocess.run([str(executable.parent / 'jcmd'), str(who['pid']), 'Thread.print'],
                                  capture_output=True, text=True, timeout=10, check=False)
            if done.returncode == 0 and 'ManagedVirtualDeviceLockManager.lock(' in done.stdout and alive(who):
                return True
        except (OSError, ValueError, KeyError, subprocess.SubprocessError):
            continue  # no thread proof, no claim of a device-lock wait
    return False


def instrumentation_wait(argv: list[str], owned: dict[int, dict[str, Any]]) -> bool:
    """An owned `adb shell am instrument` is running a test on the device. Gradle reports every few
    completed tests, so a silent window means a hung test — and the emulator plus idle-polling JVMs
    and adb server keep the tree above the CPU floor (MSGR-17.2-ANDROID, 2026-11-25: 492/648, then
    2h of silence at ~1% of a core without the emulator, five attempts)."""
    if not managed_command(argv):
        return False
    for who in owned.values():
        try:
            args = kernel_argv(who['pid']) if who and alive(who) else None
        except (OSError, ValueError, KeyError):
            continue
        if args and 'shell' in args and args[args.index('shell') + 1:][:2] == ['am', 'instrument']:
            return True
    return False
