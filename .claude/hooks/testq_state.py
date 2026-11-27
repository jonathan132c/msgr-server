#!/usr/bin/env python3
"""testq_state.py — the STATE layer behind testq.py: state directory, admit lock, pid liveness, sweep.

Split from testq.py to stay under the repo's 500-line source cap; the policy layer (who is admitted,
and when) lives there and is the half to read first. Nothing here decides admission — these are the
primitives it decides ON.

THE LOCK IS flock(2), NOT A HAND-ROLLED SENTINEL FILE, and that is a deliberate retreat. Two earlier
drafts used O_CREAT|O_EXCL plus a nonce, and adversarial review reproduced a mutual-exclusion defect
in BOTH:
  - v1 had no owner identity, so a reclaimer's live lock was deleted by the original owner's exit,
    cascading for as long as there was contention;
  - v2 added a nonce but wrote it in a SECOND syscall after the create, leaving a permanent window
    (sampled by every contender every 20-70ms) in which a brand-new live lock reads as empty, is
    judged "malformed owner", and is unlinked — measured as two processes inside the critical
    section, and 3 holders against a cap of 2.
Every one of those bugs is a consequence of emulating ownership and liveness in userspace. flock is
held by the KERNEL against an open file description and is released automatically when the process
dies — including SIGKILL, which is precisely the case the nonce machinery existed to handle. So
there is no staleness window, no reclaim, no abandonment constant, and no unlink: the lock file is a
permanent anchor that nobody ever removes.

Everything else here is TOTAL: no function raises for an ordinary environmental failure, because the
queue's contract is that a broken queue must never block a build. The one exception is _safe_dir,
which raises deliberately so acquire() can catch it and run the command unqueued.
"""
import fcntl
import hashlib
import json
import os
import random
import stat
import subprocess
import time

HOLDER_MAX_AGE = 6 * 3600       # backstop for records with no start-time (see _entry_alive)
LOCK_TIMEOUT_SECS = 15          # then proceed UNLOCKED; can only over-admit transiently, never hang
CORRUPT_GRACE_SECS = 60         # a torn write settles in milliseconds; only reap a persistent one
POLL_MIN, POLL_MAX = 1.0, 3.0
HEARTBEAT_SECS = 15     # how often a waiter says it is still queued (silence reads as a hang)
PS_TIMEOUT = 2


# Exact previous committed UI runner; it imports no native ownership/observation helpers.
LEGACY_RUNNER_SHA256 = 'bd1d9bdbbeab67b66a186a9cc5379cf9c9509876b763b1019293d2457ed593cf'


class _VerifiedLegacyRecord(dict):
    """Ephemeral verified input for pure policy; JSON cannot supply this Python type."""


def verify_legacy_record(rec):
    """Re-derive legacy physical identity on each read; never persist a trust marker."""
    if not isinstance(rec, dict):
        return rec
    rec = dict(rec)  # discard any earlier in-memory verification before rechecking physical bytes
    claim = rec.get('ui')
    binding = claim.get('wrapper') if isinstance(claim, dict) else None
    if (not isinstance(binding, dict) or 'helpers' in binding
            or binding.get('script_sha256') != LEGACY_RUNNER_SHA256):
        return rec
    path = binding.get('script')
    if not isinstance(path, str):
        return rec
    try:
        if os.path.realpath(path) != path:
            return rec
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size > 1_048_576:
                return rec
            data = handle.read(1_048_577)
        if len(data) <= 1_048_576 and hashlib.sha256(data).hexdigest() == LEGACY_RUNNER_SHA256:
            return _VerifiedLegacyRecord(rec)
    except OSError:
        pass
    return rec


def state_dir():
    """The queue's state directory. MACHINE-GLOBAL PER USER, and deliberately NOT under $TMPDIR.

    Every launchd job template sets TMPDIR=/tmp, while an interactive Claude session on macOS gets
    /var/folders/<...>/T. Rooting the queue at $TMPDIR therefore split it in two — the delivery
    lanes' gates and the sessions' subagent suites queued against DISJOINT state and never saw each
    other, which is precisely the contention the queue exists to bound. A fixed per-user path is the
    same for both. $HOME is user-owned, so the ownership checks in _safe_dir still hold, and an
    unwritable HOME fails open to running unqueued like any other state-dir failure."""
    d = os.environ.get("TESTQ_DIR", "").strip()
    if d:
        return d
    home = os.path.expanduser("~")
    if home and home != "~" and os.path.isdir(home):
        return os.path.join(home, ".claude", "testq")
    return os.path.join(os.environ.get("TMPDIR", "/tmp"), "claude-testq")


def _paths():
    d = state_dir()
    return d, os.path.join(d, "holders"), os.path.join(d, "waiters"), os.path.join(d, "lock")


def _check_dir(path):
    """Refuse any directory we do not exclusively own. Never follows a symlink."""
    st = os.lstat(path)                        # lstat: a symlink must FAIL here, not be followed
    if stat.S_ISLNK(st.st_mode):
        raise PermissionError(f"{path} is a symlink")
    if not stat.S_ISDIR(st.st_mode):
        raise NotADirectoryError(path)
    if st.st_uid != os.getuid():
        raise PermissionError(f"{path} is owned by uid {st.st_uid}, not {os.getuid()}")
    if st.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise PermissionError(f"{path} is group/other-writable")


def _safe_dir(path):
    """Create/verify one state directory, refusing anything we do not exclusively own.

    WHY: the default lives under $TMPDIR, but TMPDIR is routinely UNSET on Linux CI and in
    containers, where it falls back to the world-writable system temp directory. A pre-created
    SYMLINK at <root>/holders was shown to make the sweep DELETE files in the link target and write
    our records there — a file-clobber primitive running as the delivery bot.

    THE CHECK IS ON THE COMPONENTS WE OWN, NOT THE WHOLE PATH. An earlier draft walked every
    component and refused any symlink among them; on macOS `/tmp` IS a symlink to `/private/tmp`, so
    that rejected every state dir under /tmp and silently ran EVERY build unqueued — a far worse
    outcome than the attack it was guarding. The prefix above the state dir is system territory and
    may legitimately be a symlink; what an attacker can plant is the state dir itself or one of its
    children, and each of those is lstat-checked here."""
    parent = os.path.dirname(path.rstrip(os.sep))
    if parent and not os.path.isdir(parent):
        os.makedirs(parent, 0o700, exist_ok=True)
    if not os.path.lexists(path):
        try:
            os.mkdir(path, 0o700)
        except FileExistsError:
            pass
    _check_dir(path)


def _ensure_dirs():
    d, h, w, _ = _paths()
    for p in (d, h, w):
        _safe_dir(p)


def _read_dir(path):
    """[(token, record, readable)] for every *.json in `path`.

    `readable` is False when the file VANISHED between listdir and open — which happens constantly
    and by design, because a waiter promoting itself to a holder unlinks its waiter record. A
    vanished file is NOT evidence that its owner is dead, and treating it as such poisoned the
    liveness cache: waiter and holder share one token, so a token marked dead from the waiters
    listing then masked that owner's LIVE holder record. Measured at 3 holders against a cap of 2,
    and it could make the queue read as empty."""
    out = []
    try:
        names = sorted(os.listdir(path))
    except OSError:
        return out
    for name in names:
        if not name.endswith(".json"):
            continue
        p = os.path.join(path, name)
        try:
            with open(p) as f:
                out.append((name[:-5], verify_legacy_record(json.load(f)), True))
        except FileNotFoundError:
            out.append((name[:-5], None, False))        # vanished mid-scan — say nothing about it
        except Exception:  # noqa — corrupt or torn write
            out.append((name[:-5], None, True))
    return out


def _write_rec(path, token, rec):
    """Atomic, so a reader never sees a half-written record. The temp name carries our pid so two
    processes staging concurrently cannot clobber each other's temp file."""
    tmp = os.path.join(path, f".{token}.{os.getpid()}.tmp")
    with open(tmp, "w") as f:
        json.dump(rec, f)
    os.replace(tmp, os.path.join(path, f"{token}.json"))


def _rm(path, token):
    try:
        os.unlink(os.path.join(path, f"{token}.json"))
    except OSError:
        pass


def _age(path, token, now):
    try:
        return now - os.stat(os.path.join(path, f"{token}.json")).st_mtime
    except OSError:
        return 0.0


# ── pid liveness (mirrors lane_lease.pid_alive / pid_starttime — keep in agreement) ──────────────

def pid_alive(pid):
    """os.kill(pid, 0) existence probe — sends NO signal. EPERM (exists, not ours) counts alive."""
    if not pid or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False


def pid_starttime(pid):
    """An OPAQUE per-process start-time token, compared ONLY for equality so pid REUSE is caught.
    NEVER raises — any failure yields None. The `ps` env is PINNED (LC_ALL=C, TZ=UTC) because
    `lstart` is locale- AND timezone-dependent: an unpinned prober would read a mismatch for a LIVE
    holder and reclaim a slot still in use."""
    if not pid or pid <= 0:
        return None
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[19]
    except Exception:  # noqa — /proc absent (macOS) or unreadable -> fall through to ps
        pass
    try:
        r = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)],
                           capture_output=True, text=True, timeout=PS_TIMEOUT,
                           env={"LC_ALL": "C", "TZ": "UTC",
                                "PATH": os.environ.get("PATH", "/usr/bin:/bin")})
        out = (r.stdout or "").strip()
        return out if r.returncode == 0 and out else None
    except Exception:  # noqa — ps missing / timed out -> unknown
        return None


def _entry_alive(rec, now=None):
    """ALIVE only when the pid is alive AND identity still matches.

    THE AGE BACKSTOP IS LOAD-BEARING. A record written while `ps` was failing carries starttime None
    and would otherwise rest on bare pid liveness forever, so the first pid reuse (or any foreign
    pid, which EPERM reports as alive) makes that slot immortal and eventually wedges the machine.
    Those records expire at HOLDER_MAX_AGE. Records WITH a start-time never expire on age — a
    legitimate build may run for hours and must not be evicted while it is running."""
    if not isinstance(rec, dict):
        return False
    # A slot RETAINED over an unproven cleanup (testq.retain) names every survivor: it stays held
    # until the LAST of them is gone, each judged by this same rule.
    if any(_entry_alive({**r, "ts": rec.get("ts")}, now) for r in rec.get("retained") or ()
           if isinstance(r, dict)):
        return True
    pid = rec.get("pid")
    if not isinstance(pid, int) or not pid_alive(pid):
        return False
    recorded = rec.get("starttime")
    if not recorded:
        ts = rec.get("ts")
        if not isinstance(ts, (int, float)):
            return False
        return ((now or time.time()) - ts) < HOLDER_MAX_AGE
    now_st = pid_starttime(pid)
    return (now_st is None) or (now_st == recorded)


class _AdmitLock:
    """Exclusive lock over the admit bookkeeping, via fcntl.flock on a permanent anchor file.

    The kernel owns it: it is released when this process exits by ANY means, so there is no stale
    lock to detect, no owner identity to record, and nothing to unlink. See the module docstring for
    the two hand-rolled protocols this replaces and the defects reproduced in each.

    `entered` False means the lock was not taken within LOCK_TIMEOUT_SECS (or the anchor could not
    be opened at all); the caller proceeds UNLOCKED, which can over-admit transiently but never
    hangs. The file is NEVER unlinked — unlinking is what let two processes hold "the lock" on two
    different inodes."""

    def __init__(self, path):
        self.path, self.fd, self.entered = path, None, False

    def __enter__(self):
        try:
            self.fd = os.open(self.path, os.O_CREAT | os.O_RDWR, 0o600)
        except OSError:
            return self                                  # unwritable dir -> proceed unlocked
        deadline = time.time() + LOCK_TIMEOUT_SECS
        while True:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.entered = True
                return self
            except OSError:                              # held by someone else
                if time.time() >= deadline:
                    return self
                time.sleep(0.02 + random.random() * 0.05)

    def __exit__(self, *exc):
        if self.fd is not None:
            if self.entered:
                try:
                    fcntl.flock(self.fd, fcntl.LOCK_UN)
                except OSError:
                    pass
            try:
                os.close(self.fd)
            except OSError:
                pass
        self.fd, self.entered = None, False
        return False


def _sweep(holders_dir, waiters_dir):
    """Reap provably-dead records and report what is live. Returns (live, dead) keyed BY DIRECTORY.

    PROBING RUNS OUTSIDE THE ADMIT LOCK: it runs one `ps` per record, so doing it inside the
    critical section made that section's worst case N x PS_TIMEOUT.

    THE RETURNED LISTS ARE A SNAPSHOT AND MUST NOT DECIDE ADMISSION — judging one directly admitted
    3 holders against a cap of 1, because simultaneous starters each evaluated their own stale empty
    view. Callers re-read the cheap directory state inside the lock via _live_now(), using `dead` as
    a liveness cache. `dead` is keyed by directory because holders and waiters SHARE a token."""
    now = time.time()
    live, dead = {}, {}
    for d in (holders_dir, waiters_dir):
        live[d], dead[d] = [], set()
        for token, rec, readable in _read_dir(d):
            if not readable:
                continue                                 # vanished mid-scan — no conclusion
            if rec is None:                              # corrupt or torn write
                if _age(d, token, now) > CORRUPT_GRACE_SECS:
                    dead[d].add(token)
                    _rm(d, token)
                else:
                    live[d].append((token, {}))          # count it while it settles
                continue
            if _entry_alive(rec, now):
                live[d].append((token, rec))
            else:
                dead[d].add(token)
                _rm(d, token)
    return live, dead


def _live_now(d, dead_tokens):
    """The CURRENT contents of one state dir, minus records this dir's sweep proved dead. Cheap (no
    `ps`), so it is safe inside the lock. A record written since the probe counts as live — the
    conservative direction: at worst we deny for one poll interval."""
    return [(t, r) for t, r, readable in _read_dir(d) if readable and t not in dead_tokens]


def _self_rec(label, extra=None):
    pid = os.getpid()
    rec = {"pid": pid, "starttime": pid_starttime(pid), "label": label or "",
           "ts": time.time(), "cwd": os.getcwd()}
    if extra:
        rec.update(extra)
    return rec


def _order_key(token, rec):
    """FIFO position: the waiter's OWN recorded arrival time, tie-broken by token. Needs no shared
    counter — the earlier counter-file design produced duplicate and cross-number-space tickets.

    AN UNPARSEABLE RECORD SORTS LAST, NOT FIRST. The fallback used to be 0.0 — the epoch — so a
    single corrupt file in waiters/ outranked every real waiter, and because FIFO is rule 1
    (deliberately above the empty-queue forward-progress rule) it denied EVERYONE. Reproduced: an
    otherwise EMPTY queue with one 9-byte bad file made an admission take the full wait. Worse, the
    grace window is measured from mtime, so a record whose mtime kept refreshing never aged out and
    the wedge was permanent. Sorting it last means a record we cannot read can never hold up a
    waiter we can."""
    ts = rec.get("ts") if isinstance(rec, dict) else None
    return (ts if isinstance(ts, (int, float)) else float("inf"), token)
