"""Private durable state and process identity for the portable test lifecycle (stdlib only)."""
import contextlib
import ctypes
import fcntl
import functools
import hashlib
import json
import math
import os
import signal
import stat
import subprocess
import sys
import time
from pathlib import Path


def root_dir(override=None):
    root = Path(override or os.environ.get('GANTRY_TEST_STATE',
                                          str(Path.home() / '.claude/test-lifecycle')))
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    st = root.lstat()
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
        raise PermissionError('test lifecycle state must be a private, owned directory')
    return root


def atomic(path, value):
    path = Path(path)
    tmp = path.with_name(path.name + '.' + str(os.getpid()) + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read(path):
    try:
        return json.loads(Path(path).read_text())
    except FileNotFoundError:
        return None

# REGISTRY LOCK BUDGET. The waiter's deadline must exceed the WORST CASE of the critical
# section it waits on, or a holder doing nothing wrong starves every peer. It did not: the
# budget was 5s while process_table() — called INSIDE this lock at three sites — allows its
# own `ps` 15s precisely because a loaded box occasionally needs it (see its comment below).
# Two numbers in the same module, inconsistent by 3x, and the loser was never retried: the
# TimeoutError bubbles through supervise()'s `except ... TimeoutError` into an outcome
# `incomplete`/125, which the delivery lane then reads as "the gate obtained no verdict" and
# eventually parks a human on. Measured on the operator's box 2026-09-22: five gate-phase
# journal records in a 39-minute window, reason `test lifecycle state lock timed out`, across
# two boards (SP-21.1-EXCHANGE x4, DK-48.2-FORGE) — a quiet, recurring false incomplete.
#
# WHERE 30 COMES FROM — measured, not picked. `ps` turned out NOT to be the main term; the
# registry SCAN is. prune() deliberately retains completed runs for 24h, so a working box
# carries thousands (1677 on the operator's host), and register() walks them three times
# inside this lock while N callers serialize behind it. Reproduced against a registry seeded
# to that size, 24 concurrent admissions, one workspace:
#
#     budget  5s  ->  10 of 24 callers died 'lock timed out'   (wall  7.1s)
#     budget 15s  ->   0 of 24                                  (wall 11.7s)
#     budget 30s  ->   0 of 24                                  (wall 11.3s)
#     budget 30s  ->   0 of 48                                  (wall 22.4s)
#
# That covers the COMMON path. It is not the worst case, and the first draft of this change
# got that wrong: the call sites below hoist their own process_table() out of the lock, but
# stale() -> terminate() still takes THREE more inside it (one to enumerate, one per signal to
# defeat PID recycling) plus a 1s SIGTERM grace — so a reap of a crashed producer can hold
# this lock for 3 x PS_TIMEOUT + REAP_GRACE. Those three are load-bearing (a reap that signals
# from a stale snapshot can kill a recycled PID), so the budget covers them rather than the
# code pretending they are not there. test/lifecycle/test_lock_budget.py derives that bound
# from the source and fails if this constant stops covering it — the two numbers can no longer
# drift apart silently, which is the whole defect being fixed here.
#
# GANTRY_TEST_LOCK_WAIT is the operator override. It is BOUNDED in both directions: an
# unparseable value was already refused, but a parseable `inf` would wedge a lane forever and
# `0.0001` would reinstate the exact false-incomplete this fixes. Out-of-range falls back.
PS_TIMEOUT = 15              # the `ps` budget process_table() allows itself, below
REAP_GRACE = 1.0             # terminate()'s SIGTERM grace, also spent under the lock
# fingerprint()'s `git ls-files` budget, and the SAME defect shape as the lock budget above:
# a number sized for an idle box, on a path with no retry, whose expiry was not a degrade but
# an unhandled TimeoutExpired that killed the wrapped command. Observed live on the operator's
# host 2026-09-23 at load ~20: 24 expiries across six gate logs, one of which turned an
# otherwise-passing `dashboard-lint` into RC=1 whose entire output was the traceback. 15s
# matches PS_TIMEOUT on the same stated grounds — a loaded box occasionally needs that long —
# and expiry now returns None like every other failure here, which forfeits joining and
# nothing else.
# Raised from 15 to 60 after the fork's golden suite, fanned out beside another board's gate,
# pushed ls-files past 5s often enough for 10 spurious gate failures in one hour — generous, and
# still named so a test can shrink it.
LS_FILES_TIMEOUT = 60
# The same loaded-host reasoning, one fork further out: workspace() runs on EVERY wrapped
# command, and the operator's box on 2026-09-23 expired 24 short git invocations in a day. An
# expiry here is a verdict about the BOX, so workspace() degrades to the path it was given
# instead of raising — the budget bounds how long we wait for git, not whether we survive it.
REV_PARSE_TIMEOUT = 3        # workspace()'s `git rev-parse --show-toplevel` budget
LOCK_WAIT_MIN, LOCK_WAIT_MAX = 1, 3600
LOCK_WAIT_SECS = 60          # >= 3 * PS_TIMEOUT + REAP_GRACE, with headroom
TOOL_CACHE_DIRS = frozenset({'.vite', '.vitest', '.cache', '__pycache__', '.ruff_cache', '.mypy_cache', '.pytest_cache'})  # written INTO by tools mid-run; never inputs


def _lock_wait(timeout=None):
    if timeout is not None:
        return timeout
    raw = os.environ.get('GANTRY_TEST_LOCK_WAIT')
    try:
        value = float(raw)
    except (TypeError, ValueError):
        return LOCK_WAIT_SECS
    # `inf`/`nan` parse cleanly and are the two worst values this knob could carry: one waits
    # forever (a wedged lane nobody can attribute), the other compares False against every
    # bound and silently falls through. Range-check, never just truthiness.
    if not math.isfinite(value) or not LOCK_WAIT_MIN <= value <= LOCK_WAIT_MAX:
        return LOCK_WAIT_SECS
    return value


@contextlib.contextmanager
def locked(root, timeout=None):
    fd = os.open(root / 'lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    budget = _lock_wait(timeout)
    limit = time.monotonic() + budget
    started = time.monotonic()
    try:
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                if time.monotonic() >= limit:
                    # Name the budget in the message. The bare wording was indistinguishable
                    # from any other incomplete in the journal, which is how this hid: the
                    # reader could not tell a starved waiter from a genuinely broken run.
                    raise TimeoutError(
                        'test lifecycle state lock timed out after '
                        f'{time.monotonic() - started:.1f}s (budget {budget:g}s) — another '
                        'caller held the registry lock; raise GANTRY_TEST_LOCK_WAIT or reduce '
                        'concurrent test admission') from None
                time.sleep(.03)
        yield
    finally:
        os.close(fd)


def process_table():
    # A fanned-out golden suite puts many concurrent supervisors' `ps -axo` snapshots on the
    # box at once; observed directly on a loaded host and on CI's 2-vCPU runners, one of them
    # occasionally needs more than a few seconds to enumerate the full table. No caller retries
    # this, so a too-tight timeout here does not degrade gracefully: subprocess.TimeoutExpired
    # bubbles up through supervise()'s broad `except Exception` and turns an otherwise-successful
    # run into a spurious incomplete/125 verdict for the WHOLE supervised command. 15s gives a
    # loaded box slack without masking a genuinely hung `ps`.
    env = {**os.environ, 'LC_ALL': 'C', 'TZ': 'UTC'}
    p = subprocess.run(['ps', '-axo', 'pid=,ppid=,pgid=,uid=,stat=,lstart='],
                       capture_output=True, text=True, timeout=PS_TIMEOUT, env=env)
    if p.returncode:
        raise RuntimeError('cannot establish test process ownership')
    rows = {}
    for line in p.stdout.splitlines():
        parts = line.split(None, 5)
        if len(parts) == 6:
            pid, parent, group, uid, status, start = parts
            rows[int(pid)] = {'pid': int(pid), 'parent': int(parent), 'group': int(group),
                              'uid': int(uid), 'start': start.strip(), 'zombie': status.startswith('Z')}
    return rows


class _BsdInfo(ctypes.Structure):
    # sys/proc_info.h: status is head[1]; creation time follows six trailing uint32s.
    _fields_ = [('head', ctypes.c_uint32 * 12), ('names', ctypes.c_char * 48),
                ('tail', ctypes.c_uint32 * 6), ('seconds', ctypes.c_uint64),
                ('micros', ctypes.c_uint64)]


@functools.lru_cache(maxsize=1)
def _libproc():
    return ctypes.CDLL('/usr/lib/libproc.dylib')


def process_identity(pid):
    """Probe one kernel identity, including zombie state, without enumerating the host."""
    if sys.platform.startswith('linux'):
        try:
            raw = Path(f'/proc/{pid}/stat').read_text()
            fields = raw[raw.rfind(')') + 2:].split()
            return {'pid': pid, 'start': 'linux:' + fields[19]} if fields[0] != 'Z' else None
        except (OSError, IndexError):
            return None
    if sys.platform == 'darwin':
        try:
            info = _BsdInfo()
            lib = _libproc()
            size = lib.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info))
            if size == ctypes.sizeof(info) and info.head[1] != 5:  # SZOMB
                return {'pid': pid, 'start': f'darwin:{info.seconds}:{info.micros}'}
        except (OSError, AttributeError):
            pass
    return None  # unsupported or unreadable identity must never authorize a signal


def birth_token(pid):
    """Kernel creation identity; ps lstart's second precision cannot prove PID reuse."""
    who = process_identity(pid)
    return who['start'] if who else None


def identity(pid=None, table=None):
    if table is None:
        return process_identity(pid or os.getpid())
    row = table.get(pid or os.getpid())
    if not row or row['zombie']:
        return None
    if 'birth' not in row:
        row['birth'] = birth_token(row['pid'])
    return {'pid': row['pid'], 'start': row['birth']} if row['birth'] else None


def alive(who, table=None):
    return bool(who and identity(who.get('pid'), table) == who)


def waiter_identity(table):
    """A CLI proxy cannot outlive the engine/tool/agent that requested its work.

    Capture the original owner lineage, rather than treating later adoption by init as a new
    authorization. Watch runs use the same explicit living owner chain without any age limit.
    """
    owner = identity(table=table)
    if not owner:
        raise RuntimeError('cannot establish test caller identity')
    lineage, seen = [], {owner['pid']}
    parent = table[owner['pid']]['parent']
    while parent > 1:
        if parent in seen:
            raise RuntimeError('invalid test caller ancestry')
        seen.add(parent)
        who = identity(parent, table)
        if not who:
            # Terminal.app/iTerm sit every shell under a root-owned `login -pf`, whose
            # proc_pidinfo answers size 0 to us. A foreign-uid ancestor was never an owner
            # this uid could prove or signal, so the chain ends there instead of refusing.
            if table[parent]['uid'] != os.getuid():
                break
            raise RuntimeError('test caller ancestor disappeared before registration — the shell that launched this run exited (a `& disown`/nohup launch has no living owner); run it from a shell that stays alive or a tracked background task')
        lineage.append(who)
        parent = table[parent]['parent']
    return {'owner': owner, 'lineage': lineage}


def waiter_alive(record, table):
    # Legacy records without lineage cannot prove their original engine/tool still exists.
    if not isinstance(record, dict) or 'owner' not in record or 'lineage' not in record:
        return False
    chain = [record['owner'], *record['lineage']]
    if not all(alive(who, table) for who in chain):
        return False
    return all(table[child['pid']]['parent'] == parent['pid']
               for child, parent in zip(chain[:-1], chain[1:], strict=True))


def below(pid, ancestor, table):
    seen = set()
    while pid and pid not in seen:
        if pid == ancestor:
            return True
        seen.add(pid)
        pid = table.get(pid, {}).get('parent', 0)
    return False


def descendants(child, known, table):
    # Keep live identities only: a long golden suite may spawn thousands of short children.
    # Traversing the process tree once avoids an ever-growing history and quadratic polling.
    roots = {old['pid'] for old in known.values() if alive(old, table)}
    if alive(child, table):
        roots.add(child['pid'])
    children = {}
    for pid, row in table.items():
        children.setdefault(row['parent'], []).append(pid)
    found, pending = set(), list(roots)
    while pending:
        pid = pending.pop()
        if pid not in found:
            found.add(pid)
            pending.extend(children.get(pid, []))
    known.clear()
    known.update({pid: identity(pid, table) for pid in found
                  if identity(pid, table) is not None})
    return known


def process_environment(pid):
    """Read only in memory, from kernel argv/environment boundaries, never ps command text."""
    if sys.platform.startswith('linux'):
        try:
            return Path(f'/proc/{pid}/environ').read_bytes().split(b'\0')
        except OSError:
            return []
    if sys.platform == 'darwin':
        # KERN_PROCARGS2: argc, executable path, padding, argc NUL-delimited argv strings, env.
        libc = ctypes.CDLL(None, use_errno=True)
        mib = (ctypes.c_int * 3)(1, 49, pid)
        size = ctypes.c_size_t(max(262144, os.sysconf('SC_ARG_MAX')))
        buf = ctypes.create_string_buffer(size.value)
        if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0:
            return []
        raw = buf.raw[:size.value]
        argc = int.from_bytes(raw[:4], sys.byteorder)
        pos = raw.find(b'\0', 4)
        if pos < 0 or argc < 0:
            return []
        while pos < len(raw) and raw[pos] == 0:
            pos += 1
        for _ in range(argc):
            pos = raw.find(b'\0', pos) + 1
            if not pos:
                return []
        return raw[pos:].split(b'\0')
    return []


def capability_descendants(rec, table):
    """Recover inherited launch capabilities even after double-fork/setsid reparents a child.

    A fresh 256-bit nonce is delivered only to the owned command's environment; disk contains
    its digest. Neither an unrelated PID, command-name match, nor the public run ID authorizes
    a signal. Kernel birth is checked again after reading environment to defeat PID recycling.
    """
    digest, child = rec.get('ownershipDigest'), rec.get('child')
    if not digest or not child:
        return {}
    lower = tuple(int(x) for x in child['start'].split(':')[1:])
    found = {}
    for pid, row in table.items():
        if row['zombie'] or row['uid'] != os.getuid():
            continue
        who = identity(pid, table)
        if not who or tuple(int(x) for x in who['start'].split(':')[1:]) < lower:
            continue
        for item in process_environment(pid):
            if item.startswith(b'GANTRY_TEST_CAPABILITY='):
                value = item.partition(b'=')[2]
                if hashlib.sha256(value).hexdigest() == digest and alive(who):
                    found[pid] = who
                break
    return found


def _depth(pid, table):
    """Recorded ancestors of `pid` (cycle-safe). terminate() signals in ascending depth: a part whose
    child died before its own TERM resumed and ran its next command (DK-65.4-FORGE, 2026-11-26)."""
    seen = set()
    while pid in table and pid not in seen:
        seen.add(pid)
        pid = table[pid]['parent']
    return len(seen)


def terminate(child, known, grace=REAP_GRACE, ownership=None):
    """Only signal identities we observed below our child; never a bare reused PID."""
    table = process_table()
    descendants(child, known, table)
    targets = dict(known)
    if child:
        targets[child['pid']] = child
    for sig in (signal.SIGTERM, signal.SIGKILL):
        table = process_table()
        descendants(child, targets, table)
        if ownership:
            targets.update(capability_descendants(ownership, table))
        signalled = False
        for who in sorted(targets.values(), key=lambda w: _depth(w['pid'], table)):
            if alive(who, table):
                try:
                    os.kill(who['pid'], sig)
                    signalled = True
                except ProcessLookupError:
                    pass
        # The grace is for a process that was just asked to stop; a dead record has nothing to
        # wait for, and stale() runs this under the registry lock once per dead record — so
        # this sleep, and the two process_table() calls above, are spent holding it. That is
        # why LOCK_WAIT_SECS is sized against 3 * PS_TIMEOUT + REAP_GRACE and not against the
        # common path alone.
        if sig == signal.SIGTERM and signalled:
            time.sleep(grace)
    return targets


def _git_root_by_walking_up(path):
    """Best-effort `rev-parse --show-toplevel` fallback for workspace()'s TimeoutExpired branch: walking up for `.git` avoids returning the raw path, which collided with the "not a checkout" branch below for every caller comparing workspace keys by equality (conflict(), authenticated(), register()); no subprocess, so it cannot itself expire."""
    current = Path(path)
    for candidate in (current, *current.parents):
        if (candidate / '.git').exists():
            return str(candidate)
    return None


def workspace(path):
    path = str(Path(path).resolve())
    try:
        p = subprocess.run(['git', '-C', path, 'rev-parse', '--show-toplevel'],
                           capture_output=True, text=True, timeout=REV_PARSE_TIMEOUT)
    except subprocess.TimeoutExpired:
        return _git_root_by_walking_up(path) or path  # avoids the key collision; see docstring
    return str(Path(p.stdout.strip()).resolve()) if p.returncode == 0 else path


def dependency_trees(directory):
    names = ('node_modules', 'dashboard/node_modules', '.venv', 'venv', 'vendor')
    return [Path(directory) / name for name in names if (Path(directory) / name).exists()]


def fingerprint(directory, dependency_contents=False):
    """Tracked + untracked nonignored contents; failures disable joining, never authorize reuse."""
    try:
        p = subprocess.run(['git', '-C', directory, 'ls-files', '-z', '--cached', '--others',
                            '--exclude-standard'], capture_output=True, timeout=LS_FILES_TIMEOUT)
    except subprocess.TimeoutExpired:
        # Same answer as a non-zero exit, for the same reason: we cannot prove what the inputs
        # are, so nothing may be reused. Letting this escape instead made a slow `git` fail the
        # caller's whole command — a verdict about the box's load, reported as a verdict about
        # the code, which is how a lane parks a human on an invented cause.
        return None
    if p.returncode:
        return None  # non-git command may read arbitrary external inputs
    h = hashlib.sha256()
    for name in sorted(set(p.stdout.split(b'\0')) - {b''}):
        path = Path(directory) / os.fsdecode(name)
        h.update(name + b'\0')
        try:
            if path.is_symlink():
                h.update(b'link:' + os.fsencode(os.readlink(path)))
            elif path.is_file():
                h.update(str(path.stat().st_mode).encode())
                with path.open('rb') as f:
                    for block in iter(lambda: f.read(1024 * 1024), b''):
                        h.update(block)
            else:
                h.update(b'missing')
        except OSError:
            return None
    # Ordinary launches avoid an expensive dependency walk and cannot coalesce when such
    # inputs exist. Evidence-bearing gate/baseline phases request the content-complete profile.
    for tree in dependency_trees(directory):
        h.update(str(tree.relative_to(directory)).encode())
        if dependency_contents:
            visited = set()
            try:
                for parent, dirs, files in os.walk(tree, followlinks=True):
                    real = str(Path(parent).resolve())
                    if real in visited:
                        dirs[:] = []
                        continue
                    visited.add(real)
                    # not inputs: vitest's node_modules/.vite/*/results.json changed a gate's own fingerprint mid-gate
                    dirs[:] = sorted(d for d in dirs if d not in TOOL_CACHE_DIRS)
                    for name in sorted(files):
                        path = Path(parent) / name
                        h.update(str(path.relative_to(directory)).encode() + b'\0')
                        with path.open('rb') as f:
                            for block in iter(lambda: f.read(1024 * 1024), b''):
                                h.update(block)
            except OSError:
                return None
        else:
            st = tree.stat()
            h.update(f'{st.st_ino}:{st.st_mtime_ns}:{st.st_size}'.encode())
    return h.hexdigest()


def records(root, active=False):  # active: skip FINISHED runs by a stat, never a parse
    for path in root.glob('*/run.json'):
        if active and (path.parent / 'result.json').exists():
            continue
        value = read(path)
        if value:
            yield path.parent, value

def logical_orders(root):
    """Assign durable intent order under the registry lock; wall time is observability only.

    Keep the index separate from run.json so an already-running older supervisor cannot
    overwrite migrated ordering. Existing active reservations are migrated before a caller
    publishes its new intent. A clock step can never let that new intent overtake them.
    """
    path = root / 'intent-order.json'
    data = read(path) or {'highWater': 0, 'runs': {}}
    orders, high = data.get('runs'), data.get('highWater')
    if (not isinstance(orders, dict) or type(high) is not int or high < 0
            or any(type(v) is not int or v < 1 for v in orders.values())
            or len(set(orders.values())) != len(orders)):
        raise RuntimeError('invalid test lifecycle intent order; refusing ambiguous ownership')
    high = max([high, *orders.values()])
    missing = [(d, rec) for d, rec in records(root, active=True) if rec['runId'] not in orders]
    # Legacy active producers take precedence over pending legacy waiters. Within a branch,
    # ancestors precede descendants; their old timestamps only break otherwise unproven ties.
    missing.sort(key=lambda item: (item[1].get('stage') not in ('running', 'admission'),
                                  len(item[1].get('ancestors', [])),
                                  item[1].get('created', 0), item[1]['runId']))
    for _directory, rec in missing:
        high += 1
        orders[rec['runId']] = high
    if missing or not path.exists() or high != data['highWater']:
        atomic(path, {'highWater': high, 'runs': orders})
    return orders
