"""Recover AGP's ownerless device counter only under its Java-compatible kernel lock.

An interrupted managed-device run can leave MDLockCount positive after every JVM/emulator
has exited. AGP then polls forever, without starting a test. Never clear live reservations.
"""
import fcntl
import os
import re
import stat
import subprocess
from pathlib import Path

CONSUMER = re.compile(r'(?:^|/)(?:java|gradle|gradlew|emulator|qemu-system-[\w-]+)$', re.I)
EMULATOR = re.compile(r'(?:^|/)(?:emulator|qemu-system-[\w-]+)$', re.I)


def process_commands():
    # Executable paths, never command source: our own shell/parent contains the Gradle argv.
    # Any JVM is conservatively a consumer, including idle daemons with no visible ownership.
    done = subprocess.run(['ps', '-axo', 'comm='], capture_output=True, text=True,
                          timeout=15, check=True)
    return done.stdout.splitlines()


def managed_command(argv):
    return any(re.fullmatch(r':?(?:[\w-]+:)*[\w]+AndroidTest', str(arg)) for arg in argv)


def _private_file(path, flags):
    if path.resolve() != path:
        raise ValueError('managed-device accounting path is symlinked')
    fd = os.open(path, flags | os.O_NOFOLLOW, 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
        os.close(fd)
        raise ValueError('managed-device accounting is not a safe user-owned regular file')
    return fd


def prepare_managed_devices(argv, env):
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
    folder = avds / 'gradle-managed'
    counter = folder / 'active_gradle_devices'
    if not counter.exists() and not counter.is_symlink():
        return False
    lock_fd = _private_file(folder / 'active_gradle_devices.lock', os.O_CREAT | os.O_RDWR)
    try:
        # Java FileChannel uses POSIX record locks, NOT flock. Keep this inode permanently.
        try:
            fcntl.lockf(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return False
        fd = _private_file(counter, os.O_RDWR)
        with os.fdopen(fd, 'r+') as stream:
            value = stream.read(128)
            match = re.fullmatch(r'MDLockCount ([0-9]{1,10})', value)
            if not match:
                raise ValueError('unrecognized managed-device counter; refusing recovery')
            if int(match[1]) == 0 or any(CONSUMER.search(line.strip()) for line in process_commands()):
                return False
            # A new JVM can start after ps, but cannot reserve a device until this lock releases.
            stream.seek(0)
            stream.write('MDLockCount 0')
            stream.truncate()
            stream.flush()
            os.fsync(stream.fileno())
            return True
    finally:
        os.close(lock_fd)


def device_lock_wait(known, table):
    """A proven owned JVM waiting on AGP capacity is not useful CPU progress."""
    from test_lifecycle_process import kernel_argv, kernel_executable
    from test_lifecycle_state import alive
    try:
        if any(EMULATOR.search(line.strip()) for line in process_commands()):
            return False  # another active device can legitimately hold the capacity
    except (OSError, subprocess.SubprocessError):
        return False
    for who in known.values():
        if not who or not alive(who, table):
            continue
        try:
            pid = who['pid']
            argv = kernel_argv(pid) or []
            if 'org.gradle.launcher.daemon.bootstrap.GradleDaemon' not in argv:
                continue
            executable = kernel_executable(pid)
            if executable is None or executable.name != 'java':
                continue
            jcmd = executable.parent / 'jcmd'
            done = subprocess.run([str(jcmd), str(pid), 'Thread.print'], capture_output=True,
                                  text=True, timeout=10, check=False)
            if (done.returncode == 0 and alive(who)
                    and 'ManagedVirtualDeviceLockManager.lock(' in done.stdout):
                return True
        except (OSError, ValueError, subprocess.SubprocessError):
            continue  # no thread proof, no claim of a device lock wait
    return False
