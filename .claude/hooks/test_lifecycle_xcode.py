"""Identify run-owned Xcode helpers; callers still terminate and verify them."""
from __future__ import annotations

import ctypes
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

from test_lifecycle_process import kernel_executable as _kernel_executable
from test_lifecycle_state import alive


def _active_ibtoold() -> Path | None:
    env = {key: value for key, value in os.environ.items()
           if key in {'HOME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR'}}
    result = subprocess.run(['/usr/bin/xcode-select', '-p'], capture_output=True,
                            text=True, timeout=5, check=False, env=env)
    value = result.stdout.strip()
    if result.returncode or not value or '\n' in value or '\0' in value:
        return None
    developer = Path(value)
    if not developer.is_absolute():
        return None
    expected = (developer / 'usr/bin/ibtoold').resolve(strict=True)
    return expected if expected.is_file() else None


def managed_xcode_helper(who: dict[str, Any],
                         owned: dict[int, dict[str, Any]]) -> dict[str, Any] | None:
    if sys.platform != 'darwin':
        return None
    try:
        pid = who.get('pid')
        if type(pid) is not int or pid <= 0 or owned.get(pid) != who or not alive(who):
            return None
        executable = _kernel_executable(pid)
        if executable is None or executable.name != 'ibtoold':
            return None
        expected = _active_ibtoold()
        if (expected is None or executable.resolve(strict=True) != expected
                or not alive(who)):
            return None
        return {'pid': pid, 'start': who['start'], 'kind': 'xcode-ibtoold',
                'executable': str(expected)}
    except (OSError, ValueError, TypeError, AttributeError,
            ctypes.ArgumentError, subprocess.SubprocessError):
        return None
