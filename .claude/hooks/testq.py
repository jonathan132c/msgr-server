#!/usr/bin/env python3
"""testq.py — the MACHINE-GLOBAL admission queue for test/build commands.

Bounds how many test commands run AT ONCE across every board, repo, worktree and session: lane caps
are per-repo and additive and the loop's single-flight lock is per-instance, so no board's tick can
see another's.

WHAT THE BOUND IS AND IS NOT. TESTQ_MAX_SLOTS is a STEADY-STATE bound, not a hard ceiling. A waiter
that reaches TESTQ_WAIT_MAX promotes itself and runs, so for builds LONGER than the wait, peak
concurrency can exceed the cap (measured: cap 2, four 8s builds, 3s wait -> peak 4). That is the
deliberate trade: this file may never be the reason a build does not run, because a queue that
blocks a gate past its caller's timeout produces no output at all, which the lane reads as an
incomplete gate and PARKS the ticket. Smoothing without the power to stall is worth more here than
a cap that can park work. Size TESTQ_WAIT_MAX so that WAIT + BUILD fits the caller's timeout — the
queue cannot see that budget and cannot enforce it. Contention does not merely slow suites, it makes them WRONG — a suite measured at 84s
idle has failed at 2716s under load while CI stayed green. Rationale, measurements and the v1
coverage limits: docs/reference/test-admission.md.

THE BOUND IS A COUNT WE CONTROL, NOT A LOAD AVERAGE — AND THE ORIGINAL ARGUMENT FOR THAT WAS WRONG.
An earlier draft of this docstring claimed load "cannot discriminate in either direction", citing a
steady state of 3.05-3.20 against a 1.94-2.06 incident. Those readings were CONTAMINATED: orphaned
busy-loop processes from two sessions' load probes had pinned cores for ~20 hours, adding ~+0.44 of ratio (7 processes on 16 cores). On a clean floor (~0.9) a 1.75 threshold discriminates
perfectly well, so the "quieter than normal" anomaly was an artefact and the claim built on it was
false. The holder count is still the right bound, for the reasons that survive the correction: it is
EXACT rather than inferred, immune to foreign load, and needs no calibration against a baseline that
shifts by more than 2 with ordinary session activity. TESTQ_LOAD_RATIO remains a catastrophic valve, DEFAULT OFF — unset means
load is never consulted, the only setting that cannot freeze a machine on a reading it cannot trust.

FAIL OPEN, ALWAYS. Every degraded path ADMITS — unreadable/foreign-owned state dir, unwritable
TMPDIR, any exception, and a wait past TESTQ_WAIT_MAX (which runs the command anyway, loudly). An
EMPTY queue always admits. The only losable thing here is parallelism.

TESTQ_WAIT_MAX MUST STAY UNDER THE CALLER'S OWN COMMAND TIMEOUT. The bypass is what makes this safe
and is reachable only if we get there first. Claude Code's Bash tool caps a call at 600s, so an
earlier 1800s default let the TOOL kill the build: no bypass, no output, and the lane's gate agent
reports `incomplete` -> the advisory rescue correctly refuses -> the ticket PARKS as
gate-incomplete. A queue must never be able to park a ticket. Hence 45s: the quantity that must fit is WAIT + BUILD, and the
tool's DEFAULT budget is 120s, not its 600s cap. Any gate longer than that needs an explicit
timeout from its caller regardless of this queue — the wait must only ever be a fraction of it.

FIFO, so waiting cannot starve — see _may_admit, whose RULE ORDER is the design. Ordering is the
waiter's own recorded (ts, token); a shared counter file collided under concurrency and produced
duplicate tickets plus a fallback from a different number space.

REENTRANCY. Nested gates are legitimate, so the token is exported as TESTQ_TOKEN and an inherited
one passes through — but only after being VALIDATED against a live holder, or a detached survivor
inherits a released token and bypasses admission forever, invisibly.

LIVENESS. A SIGKILLed holder never releases, so acquires reclaim holders by pid + start-time (so a
RECYCLED pid is not mistaken for the original). A record whose start-time could not be captured at
WRITE time falls back to bare pid liveness, which alone would make the slot immortal after pid
reuse — so those also expire at HOLDER_MAX_AGE. Mirrors lane_lease.pid_alive/pid_starttime; kept
separate because this file must run where there is no lane engine.

Usage:
  testq.py run   [--label L] -- CMD [ARGS...]   supervised admission; incomplete exits 125
  testq.py status [--json]                      who holds, who waits, and why
  testq.py sweep                                drop dead holders/waiters

Env:
  TESTQ_DISABLE=1   hard off — every acquire admits immediately (operator kill switch)
  TESTQ_DIR         state dir (default ~/.claude/testq); one queue per machine, per user
  TESTQ_MAX_SLOTS   holder ceiling (default: max(2, cores // 4), matching the belt ceiling)
  TESTQ_WAIT_MAX    seconds before admitting anyway (default 45; WAIT + BUILD must fit
                    the caller's timeout, whose default is 120s — not its 600s cap)
  TESTQ_LOAD_RATIO  OPTIONAL catastrophic valve; unset = load is never consulted
  TESTQ_TOKEN       set for children; a LIVE one means "already holding a slot"
"""
import argparse
import json
import os
import random
import re
import sys
import time

# The state layer: state dir, admit lock, pid liveness, sweep. Same directory, so a plain import
# works whether this is run as a script or imported by compact_run.py beside it.
from testq_state import (
    HEARTBEAT_SECS,
    POLL_MAX,
    POLL_MIN,
    _AdmitLock,
    _ensure_dirs,
    _entry_alive,
    _live_now,
    _order_key,
    _paths,
    _rm,
    _self_rec,
    _sweep,
    _write_rec,
    state_dir,
)

SENTINEL_INHERITED = "inherited"

# THE CLOCK/WAIT SEAM (DK-49.8-FORGE). _acquire's deadline, heartbeat cadence and poll wait go
# through these two module attributes, so a selftest can drive the REAL admission loop on a
# controlled clock in-process (import the module, assign the attributes) and assert the boundaries
# — before, at and after the deadline, each heartbeat — without waiting a production interval out.
# _wait is ONE seam for both poll branches (a plain sleep, or the owner's cancel event that every
# supervised run polls through), so a mutant in either branch is visible to the same probe. Nothing
# reads them from the environment or argv: in production they are time.time and the two waits
# below, always, and the token/record timestamps keep using time.time directly.
_clock = time.time


def _wait(delay, cancel):
    if cancel is None:
        time.sleep(delay)
    else:
        cancel.wait(delay)

def _int_env(name, default, low=1):
    try:
        v = int(str(os.environ.get(name, "")).strip())
    except (TypeError, ValueError):
        return default
    return v if v >= low else default


def cores():
    try:
        n = os.cpu_count()
        return int(n) if n and n > 0 else 0
    except Exception:  # noqa — cannot-measure
        return 0


def max_slots():
    """The holder ceiling, derived from core count so a bigger host gets more parallelism without an
    edit: 16 cores -> 4, 32 -> 8. The floor of 2 is deliberate — 1 would serialize the fleet behind
    one suite, which on an 8-lane board with ~10-minute gates is itself a stall.

    DERIVED THE SAME WAY AS lane_belt_ceiling() (cores // 4), and that agreement is the point. An
    earlier draft used cores // 8 here while the belt used cores // 4, so the belt was tuned to
    admit exactly TWICE what the queue could hold: the surplus lanes could only ever wait out
    TESTQ_WAIT_MAX and then bypass, which is all of the delay and none of the bound. If you change
    one, change the other."""
    n = cores()
    return _int_env("TESTQ_MAX_SLOTS", max(2, n // 4) if n else 2)


def load1():
    try:
        return float(os.getloadavg()[0])
    except (OSError, AttributeError, ValueError, IndexError):
        return None


def overloaded():
    """The OPTIONAL catastrophic valve. False unless TESTQ_LOAD_RATIO is explicitly set AND the host
    is measurable AND load/cores >= it. Default-off is the point: this host's normal state is busier
    than the incident such a threshold would exist to catch (see the module docstring)."""
    raw = str(os.environ.get("TESTQ_LOAD_RATIO", "")).strip()
    if not raw:
        return False
    try:
        ratio = float(raw)
    except ValueError:
        return False
    lo, c = load1(), cores()
    if lo is None or not c or ratio <= 0:
        return False
    return (lo / c) >= ratio


def _may_admit(live_holders, live_waiters, me):
    """(bool, reason). THE ORDER OF THESE RULES IS THE DESIGN.

    A first draft put the empty-queue rule first and measured LIFO: three waiters behind one blocker
    completed third, second, first, because every waiter saw `live_holders == []` the instant the
    blocker released, so the ordering rule below was dead code."""
    cap = max_slots()
    # 1. FIFO FIRST. Whoever queued ahead goes ahead, holders or no holders. Any rule above this one
    #    silently disables it the moment the queue drains — exactly when ordering matters.
    ahead = [w for w in live_waiters if _order_key(*w) < me]
    if ahead:
        return False, f"position {len(ahead) + 1} of {len(live_waiters)} in the queue (FIFO)"
    # 2. FORWARD-PROGRESS GUARANTEE: the only test on the machine is never blocked by this file.
    if not live_holders:
        return True, "queue empty"
    # 3. The exact, instant bound on what WE are running. This is the real cap.
    if len(live_holders) >= cap:
        return False, (f"{len(live_holders)}/{cap} slots held, "
                       f"{len(live_waiters)} waiting")
    # 4. The optional catastrophic valve, default OFF (see overloaded()).
    if overloaded():
        return False, f"host load {load1()} on {cores()} core(s) over TESTQ_LOAD_RATIO"
    return True, f"admitted ({len(live_holders) + 1}/{cap} slots)"


# A token is a filename component we build from our own pid/clock/random. Anything else is not ours.
_TOKEN_RE = re.compile(r"\A[0-9A-Za-z._-]{1,128}\Z")


def _token_is_live(token):
    """Does `token` name a holder record that is still alive? An inherited token that does not is a
    detached survivor's leftover, and honouring it would bypass admission forever, invisibly.

    The SHAPE is checked first: this value comes from the environment, and it is interpolated into a
    path. `../../x` resolved outside the state dir and passed through. Not an escalation (anyone who
    can set it can set TESTQ_DISABLE) but this file already treats the variable as untrusted enough
    to validate its liveness; validating its shape is the other half of that."""
    if not _TOKEN_RE.match(token or ""):
        return False
    try:
        with open(os.path.join(_paths()[1], f"{token}.json")) as f:
            return _entry_alive(json.load(f))
    except Exception:  # noqa — unreadable/absent -> not live
        return False


class AdmissionCancelled(Exception):
    """The owner stopped waiting; cancellation must never admit a command."""


def _check_cancel(cancel):
    if cancel is not None and cancel.is_set():
        raise AdmissionCancelled("test admission cancelled")


def acquire(label="", cancel=None):
    """Block until a slot is free, then return a token for release(). Returns SENTINEL_INHERITED for
    a LIVE inherited token (reentrancy), and admits on TESTQ_DISABLE or queue errors.
    Explicit owner cancellation raises AdmissionCancelled instead of admitting."""
    _check_cancel(cancel)
    if os.environ.get("TESTQ_DISABLE", "").strip() == "1":
        return SENTINEL_INHERITED
    # ONLY A TOKEN NAMING A LIVE HOLDER PASSES THROUGH. The sentinel is deliberately NOT accepted
    # here: acquire() returns it for TESTQ_DISABLE and for any internal error, so accepting it from
    # the environment made it a permanent, inheritable, undiagnosable bypass — one transient failure
    # anywhere and every descendant build skipped admission forever. cmd_run no longer exports it,
    # so nothing legitimate can present it.
    inherited = os.environ.get("TESTQ_TOKEN", "").strip()
    if inherited and _token_is_live(inherited):
        return SENTINEL_INHERITED
    try:
        return _acquire(label, cancel)
    except AdmissionCancelled:
        raise
    except Exception as e:  # noqa — a broken queue must never block a build
        print(f"testq: queue unavailable ({e.__class__.__name__}: {e}) — running unqueued",
              file=sys.stderr)
        return SENTINEL_INHERITED


def _acquire(label, cancel=None):
    _ensure_dirs()
    _, holders, waiters, lockp = _paths()
    token = f"{os.getpid()}-{int(time.time() * 1000)}-{random.randrange(1 << 30)}"
    wait_max = _int_env("TESTQ_WAIT_MAX", 45)
    deadline = _clock() + wait_max
    me = None
    registered = False
    announced = False
    started = _clock()
    last_beat = 0
    try:
        while True:
            _check_cancel(cancel)
            _, dead = _sweep(holders, waiters)             # probing OUTSIDE the lock (see _sweep)
            with _AdmitLock(lockp):
                _check_cancel(cancel)
                if not registered:
                    rec = _self_rec(label)
                    _write_rec(waiters, token, rec)
                    registered = True
                    me = _order_key(token, rec)
                # RE-READ under the lock: the sweep's lists are stale by construction, and deciding
                # on them admits every simultaneous starter at once (see _sweep).
                # dead is keyed BY DIRECTORY: holders and waiters share a token, so a single flat
                # set let a token retired from waiters/ mask that owner's LIVE holder record.
                ok, reason = _may_admit(_live_now(holders, dead[holders]),
                                        _live_now(waiters, dead[waiters]), me)
                if ok:
                    _rm(waiters, token)
                    registered = False
                    _write_rec(holders, token, _self_rec(label))
                    return token
            # OBSERVABLE WAITING. A single line followed by silence is indistinguishable from a
            # hang, and a watcher (human or agent) that reads a slow suite as a hung one starts
            # killing things — which is how a queue turns into an outage. So: say the position
            # immediately, then heartbeat while waiting, so "behind N" is always distinguishable
            # from "stuck". Every line goes to stderr, so it can never contaminate a build's stdout.
            waited = int(_clock() - started)
            if not announced:
                print(f"testq: waiting for a test slot — {reason}; will run anyway after "
                      f"{wait_max}s regardless", file=sys.stderr)
                announced = True
            elif waited - last_beat >= HEARTBEAT_SECS:
                last_beat = waited
                print(f"testq: still waiting ({waited}s of {wait_max}s) — {reason}", file=sys.stderr)
            if _clock() >= deadline:
                # FAIL OPEN, LOUDLY. Waiting longer risks the caller's own deadline, and a build
                # killed mid-wait produces NO output at all — which the lane reads as an incomplete
                # gate and PARKS. A contended run that at least RAN is the better failure.
                with _AdmitLock(lockp):
                    _check_cancel(cancel)
                    _rm(waiters, token)
                    registered = False
                    _write_rec(holders, token, _self_rec(label, {"bypassed": True}))
                print(f"testq: waited {wait_max}s for a slot ({reason}) — RUNNING ANYWAY so the "
                      f"lane cannot stall. The queue never fails a command: a wait expiring is not "
                      f"a test result, it just means this run may be wall-clock contended.",
                      file=sys.stderr)
                return token
            delay = POLL_MIN + random.random() * (POLL_MAX - POLL_MIN)
            _wait(delay, cancel)
    finally:
        if registered:                              # never leave a phantom waiter blocking the queue
            _rm(waiters, token)


def release(token):
    """Total: releasing an unknown/inherited/already-released token is a no-op."""
    if not token or token == SENTINEL_INHERITED:
        return
    try:
        _rm(_paths()[1], token)
    except Exception:  # noqa — never let cleanup raise into a build's exit path
        pass


def acquire_for(argv, log=None):
    """acquire() for a WRAPPER: label the slot from `argv` and never raise. Returns a token or None.

    Lives here rather than in compact_run so the queue's own degradation policy stays with the
    queue — a caller should not have to restate what "fail open" means."""
    emit = log or (lambda m: print(m, file=sys.stderr))
    try:
        return acquire(label=" ".join(argv[:3])[:120])
    except Exception as e:  # noqa — a broken queue must never block a build
        emit(f"testq: queue unavailable ({e.__class__.__name__}) — running unqueued")
        return None


def release_safe(token):
    """release() that cannot raise into a build's exit path."""
    try:
        release(token)
    except Exception:  # noqa
        pass


# ── CLI ─────────────────────────────────────────────────────────────────────────────────────────

def cmd_run(args):
    if not args.cmd:
        print("testq: run needs a command after --", file=sys.stderr)
        return 2
    # Admission remains fail-open for capacity; process/workspace ownership does not.
    # The supervisor calls acquire() directly, owns the token, and drains descendants
    # before release. Never trust an inherited token to bypass lifecycle supervision.
    try:
        from test_lifecycle import supervised_run
    except ImportError as exc:
        print(f"testq: lifecycle unavailable ({exc}) — refusing unsupervised run", file=sys.stderr)
        return 125
    done = supervised_run(args.cmd, cwd=os.getcwd(), env=dict(os.environ),
                          timeout=args.timeout, mode=args.mode,
                          phase=args.label or "testq", admission=True, capture_output=False)
    if done.returncode == 125:
        print("testq: " + done.lifecycle["reason"], file=sys.stderr)
    return done.returncode


def _rows(entries, now):
    out = []
    for t, rec in entries:
        rec = rec if isinstance(rec, dict) else {}
        out.append({"token": t, "label": rec.get("label", ""), "pid": rec.get("pid"),
                    "age_secs": round(now - rec.get("ts", now)),
                    "bypassed": bool(rec.get("bypassed"))})
    return out


def cmd_status(args):
    _ensure_dirs()
    _, holders, waiters, _ = _paths()
    live, _ = _sweep(holders, waiters)
    live_h, live_w = live[holders], live[waiters]
    now = time.time()
    state = {"slots": max_slots(), "cores": cores(), "load1": load1(),
             "load_valve_armed": bool(str(os.environ.get("TESTQ_LOAD_RATIO", "")).strip()),
             "dir": state_dir(), "holders": _rows(live_h, now),
             "waiters": sorted(_rows(live_w, now), key=lambda r: -r["age_secs"])}
    if args.json:
        print(json.dumps(state, indent=2))
        return 0
    print(f"testq: {len(state['holders'])}/{state['slots']} slots held, "
          f"{len(state['waiters'])} waiting — load {state['load1']} on {state['cores']} core(s)")
    for r in state["holders"]:
        print(f"  HOLD  {r['label'] or '?'} pid={r['pid']} {r['age_secs']}s"
              f"{' [bypassed the queue]' if r['bypassed'] else ''}")
    for r in state["waiters"]:
        print(f"  WAIT  {r['label'] or '?'} pid={r['pid']} {r['age_secs']}s")
    return 0


def cmd_sweep(_args):
    _ensure_dirs()
    _, holders, waiters, _ = _paths()
    live, _ = _sweep(holders, waiters)
    h, w = live[holders], live[waiters]
    print(f"testq: {len(h)} live holder(s), {len(w)} live waiter(s)")
    return 0


def main(argv=None):
    p = argparse.ArgumentParser(prog="testq.py", description=__doc__.split("\n")[0])
    sub = p.add_subparsers(dest="which", required=True)
    r = sub.add_parser("run", help="acquire a slot, run a command, release")
    r.add_argument("--label", default="")
    r.add_argument("--mode", choices=("read", "mutate", "orchestrate", "watch"), default="read")
    r.add_argument("--timeout", type=float, default=900)
    r.add_argument("cmd", nargs=argparse.REMAINDER)
    r.set_defaults(fn=cmd_run)
    s = sub.add_parser("status", help="who holds, who waits")
    s.add_argument("--json", action="store_true")
    s.set_defaults(fn=cmd_status)
    sw = sub.add_parser("sweep", help="drop dead holders/waiters")
    sw.set_defaults(fn=cmd_sweep)
    args = p.parse_args(argv)
    if args.which == "run" and args.cmd and args.cmd[0] == "--":
        args.cmd = args.cmd[1:]
    return args.fn(args)


if __name__ == "__main__":
    sys.exit(main())
