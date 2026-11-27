"""Read kernel process image/argv, without exposing a process environment."""
from __future__ import annotations

import ctypes
import os
import sys
from pathlib import Path

from test_lifecycle_state import _libproc


def kernel_executable(pid: int) -> Path | None:
    if type(pid) is not int or pid <= 0:
        return None
    if sys.platform.startswith('linux'):
        return Path(os.readlink(f'/proc/{pid}/exe'))
    if sys.platform != 'darwin' or (library := _libproc()) is None:
        return None
    function = library.proc_pidpath
    function.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    function.restype = ctypes.c_int
    buffer = ctypes.create_string_buffer(4096)
    count = function(pid, buffer, ctypes.sizeof(buffer))
    if count <= 0 or count >= ctypes.sizeof(buffer):
        return None
    path = Path(os.fsdecode(buffer.value))
    return path if path.is_absolute() else None


def _darwin_argv(data: bytes) -> list[str] | None:
    """KERN_PROCARGS2: argc, executable, padding, exactly argc arguments; ignore the rest."""
    if len(data) < ctypes.sizeof(ctypes.c_int):
        return None
    argc = int.from_bytes(data[:4], sys.byteorder, signed=True)
    if not 1 <= argc <= 4096:
        return None
    end = data.find(b'\0', 4)
    if end < 0:
        return None
    pos = end + 1
    while pos < len(data) and data[pos] == 0:
        pos += 1
    argv = []
    for _ in range(argc):
        end = data.find(b'\0', pos)
        if end < 0:
            return None
        argv.append(os.fsdecode(data[pos:end]))
        pos = end + 1
    return argv


def kernel_argv(pid: int) -> list[str] | None:
    if type(pid) is not int or pid <= 0:
        return None
    if sys.platform.startswith('linux'):
        data = Path(f'/proc/{pid}/cmdline').read_bytes()
        return [os.fsdecode(value) for value in data[:-1].split(b'\0')] if data.endswith(b'\0') else None
    if sys.platform != 'darwin':
        return None
    library = ctypes.CDLL(None, use_errno=True)
    mib = (ctypes.c_int * 3)(1, 49, pid)  # CTL_KERN, KERN_PROCARGS2
    size = ctypes.c_size_t(1024 * 1024)
    buffer = ctypes.create_string_buffer(size.value)
    if library.sysctl(mib, 3, buffer, ctypes.byref(size), None, 0) != 0:
        return None
    return _darwin_argv(buffer.raw[:size.value])
