"""Detached execution owner. Callers may disappear; commands and durable verdicts remain owned."""
import hashlib
import json
import os
import re
import secrets
import signal
import subprocess
import sys
import threading
import time
from pathlib import Path

# BUILD DAEMONS ARE INFRASTRUCTURE, NOT UNOBSERVED TEST WORK. A Gradle daemon (and the Kotlin
# compile daemon it spawns) is designed to outlive the build that started it, so under the
# straggler rule in supervise() every Gradle gate exited 125 with "owned descendants were still
# running" (six for six on 2026-09-23, both ANDROIDAPP lanes) and the flaky-gate rail retried a
# verdict that could never arrive. A straggler matching this pattern is still TERMINATED -- nothing
# is left running -- but it does not overturn the command's own exit code. Anything else that
# outlives the command is still what it always was: a test that backgrounded work and exited
# early, which is incomplete.
BUILD_DAEMON = re.compile(r'org\.gradle\.launcher\.daemon\.bootstrap\.GradleDaemon'
                          r'|org\.jetbrains\.kotlin\.daemon\.KotlinCompileDaemon')

from test_lifecycle_state import (
    alive,
    atomic,
    capability_descendants,
    descendants,
    fingerprint,
    identity,
    locked,
    logical_orders,
    process_table,
    read,
    records,
    terminate,
    waiter_alive,
)

# ONE SLOW `ps` IS A BUSY HOST, NOT A DEAD RUN. supervise() snapshots the table ~once a second for
# the whole command, so a 90-minute Gradle phase takes thousands of them; with no retry a single
# miss past PS_TIMEOUT hit the broad `except` below and KILLED the build as incomplete/125 — 43
# Android gate phases on APP10, 2026-09-27..30, under a load a full Gradle build causes by itself.
# Retry a timeout only: a non-zero `ps` still fails at once, and three straight misses still do.
SNAPSHOT_ATTEMPTS = 3

# A DEADLOCK IS A VERDICT, NOT AN INTERRUPTION. A command whose owned process tree burns (almost)
# no CPU and writes no output is parked on something that will never arrive; waiting out the
# deadline reports it incomplete/125, which every caller reads as "re-run, nothing to repair" —
# SP-31.1-IOS re-ran a deadlocked `swift test` against a 2h deadline for 8h. A starved-but-working
# command still accrues CPU, so it is never caught here. 0 disables; a watch is idle by design.
# SCOPE: the deadline is checked first, so a run whose --timeout is <= STALL_SECS still ends 125.
STALL_SECS = 900
STALL_EXIT = 124  # timeout(1)'s code: complete and failing, never 125
# "Almost": an idle event loop or JVM still ticks a few centiseconds, so progress is a RATE —
# 0.2% of one core over the window — not any change. An idle lifecycle waiter polls at ~0.6%.
STALL_CPU_RATE = 0.002


def stall_secs():
    try:
        return max(0.0, float(os.environ.get('GANTRY_TEST_STALL_SECS', STALL_SECS)))
    except ValueError:
        return float(STALL_SECS)


def cpu_seconds(pids):
    """Cumulative CPU of the live pids, centisecond-grained on both platforms."""
    if sys.platform.startswith('linux'):  # procps `time=` is whole seconds; /proc has the ticks
        ticks = 0
        for pid in pids:
            try:
                fields = Path(f'/proc/{pid}/stat').read_text().rpartition(')')[2].split()
                ticks += int(fields[11]) + int(fields[12])  # utime + stime
            except (OSError, ValueError, IndexError):
                pass  # exited between the snapshot and the read
        return ticks / os.sysconf('SC_CLK_TCK')
    out = subprocess.run(['ps', '-o', 'time=', '-p', ','.join(map(str, sorted(pids)))],
                         capture_output=True, text=True, timeout=15).stdout
    total = 0.0
    for stamp in out.split():  # [[DD-]HH:]MM:SS.cc
        days, _, clock = stamp.rpartition('-')
        seconds = 0.0
        for part in clock.split(':'):
            seconds = seconds * 60 + float(part)
        total += seconds + int(days or 0) * 86400
    return total


def stall_pids(rec, known, table):
    """The owned tree, what escaped it by double-fork, and any build daemon doing its work."""
    pids = {rec['child']['pid'], *known, *capability_descendants(rec, table)}
    # A REUSED Gradle daemon predates the run, so no ownership proof reaches it; its client waits
    # silently while it works. Counting its CPU can only delay a verdict, never fabricate one.
    daemons = subprocess.run(['ps', '-axo', 'pid=,command='], capture_output=True, text=True,
                             timeout=15).stdout.splitlines()
    return pids | {int(line.split(None, 1)[0]) for line in daemons if BUILD_DAEMON.search(line)}


def snapshot():
    for attempt in range(SNAPSHOT_ATTEMPTS):
        try:
            return process_table()
        except subprocess.TimeoutExpired:
            if attempt == SNAPSHOT_ATTEMPTS - 1:
                raise


def live_waiters(directory, table):
    return any(waiter_alive(read(p), table) for p in directory.glob('waiter-*.json'))


def reservation_path(root, rec, orders):
    """Compare the first divergent resource-owning branch, not one shared oldest timestamp.

    A running reader's nested read keeps precedence over an outside queued writer. Sibling
    mutations share their parent's reservation but must still serialize against each other.
    Resource-neutral orchestration cannot grant precedence over a real earlier consumer.
    """
    path = []
    for run_id in reversed(rec.get('ancestors', [])):
        ancestor = read(root / run_id / 'run.json')
        if (ancestor and ancestor['mode'] != 'orchestrate'
                and not read(root / run_id / 'result.json')):
            path.append(orders[ancestor['runId']])
    path.append(orders[rec['runId']])
    return path


def conflict(root, directory, rec, table):
    if rec['mode'] == 'orchestrate':
        return False
    ancestors = set(rec.get('ancestors', []))
    orders = logical_orders(root)
    reservation = reservation_path(root, rec, orders)
    for other_dir, other in records(root, active=True):
        if other_dir == directory or other['runId'] in ancestors:
            continue
        if other['workspace'] != rec['workspace'] or other['mode'] == 'orchestrate':
            continue
        if read(other_dir / 'result.json'):
            continue
        if rec['mode'] != 'mutate' and other['mode'] != 'mutate':
            continue
        if reservation_path(root, other, orders) < reservation:
            return True
    return False


def supervise(directory, spec):
    directory = Path(directory)
    root = directory.parent
    rec = read(directory / 'run.json')
    # Admission diagnostics share the owned stderr stream instead of disappearing at detach.
    diagnostic = (directory / 'stderr.log').open('a', buffering=1)
    sys.stderr = diagnostic
    start = time.monotonic()
    child = None
    known = {}
    token = None
    admitted = False
    acquired = []
    stopped = []
    execution = cleanup = 0.0
    queue = 0.0
    outcome, code, reason = 'incomplete', 125, 'supervisor interrupted'
    hung = None
    cancelled = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda s, _f: cancelled.append(s))
    try:
        table = snapshot()
        rec['supervisor'] = identity(table=table)
        if not rec['supervisor']:
            raise RuntimeError('cannot establish supervisor identity')
        atomic(directory / 'run.json', rec)
        limit = start + spec['timeout'] if spec['timeout'] else float('inf')

        def interrupted(table=None):
            # Returns the CAUSE, not a bool: a journal line reading "cancelled, owner exited, or
            # deadline expired" names three causes and diagnoses none.
            if cancelled:
                return 'cancelled by signal'
            if (directory / 'cancel').exists():
                return 'cancel requested'
            if not live_waiters(directory, table if table is not None else snapshot()):
                return 'owner exited'
            if time.monotonic() >= limit:
                return 'deadline expired'
            return None

        # `ps -axo` every 100ms is what made a fanned-out CI suite ~1.4x slower: N supervisors
        # each stealing a slice of two vCPUs. React fast at first, then back off to one snapshot
        # per second — cancellation and owner death are bounded, not instant.
        delay = .1
        while True:
            table = snapshot()
            why = interrupted(table)
            if why:
                raise TimeoutError(why + ' before execution')
            with locked(root):
                blocked = conflict(root, directory, rec, table)
                if not blocked:
                    rec['stage'] = 'admission'
                    atomic(directory / 'run.json', rec)
            if not blocked:
                break
            time.sleep(delay)
            delay = min(delay * 1.5, 1.0)
        # Admission owns the supervisor PID, not an interruptible agent. Run its bounded wait in
        # a thread so owner death still cancels before a command can start. Queue's own existing
        # fail-open policy remains unchanged. Join before exiting so any late token is released.
        if spec.get('admission'):
            import testq

            cancel_admission = threading.Event()
            admission_errors = []
            label = (" ".join(spec['argv'][:3])[:120]
                     if spec['phase'] in ('compact', 'command', 'testq') else spec['phase'])

            def acquire():
                try:
                    acquired.append(testq.acquire(label, cancel=cancel_admission))
                except testq.AdmissionCancelled:
                    pass
                except Exception as exc:
                    admission_errors.append(exc)
            thread = threading.Thread(target=acquire, daemon=True)
            thread.start()
            delay = .1
            while thread.is_alive():
                why = interrupted()
                if why:
                    print('test lifecycle: cancelled while waiting for a test slot; '
                          'no command started', file=sys.stderr)
                    cancel_admission.set()
                    # Wake the queue's own finally block so it removes its exact waiter.
                    # Its state lock has a 15s ceiling; leave a bounded margin for that case.
                    thread.join(20)
                    raise TimeoutError(why + ' while waiting for a test slot')
                thread.join(delay)  # same ps-storm as the pre-execution loop: back off
                delay = min(delay * 1.5, 1.0)
            if admission_errors:
                raise RuntimeError('test admission could not complete: ' + str(admission_errors[0]))
            token = acquired[0] if acquired else None
            admitted = True
            if token and token != testq.SENTINEL_INHERITED:
                os.environ['TESTQ_TOKEN'] = token
            else:
                inherited = os.environ.get('TESTQ_TOKEN', '').strip()
                if inherited == testq.SENTINEL_INHERITED or not testq._token_is_live(inherited):
                    os.environ.pop('TESTQ_TOKEN', None)
        why = interrupted()
        if why:
            raise TimeoutError(why + ' during admission')
        queue = time.monotonic() - start
        if not rec.get('inputsInherited'):  # the read-mode parent already holds this proof
            current_inputs = fingerprint(rec['workspace'],
                                         dependency_contents=rec['inputProfile'] == 'full-dependencies')
            # Only a fingerprint PAIR can witness a change. Once either side is None the answer is
            # "unknown", never "changed" — and a None fingerprint already forfeited joining at
            # registration (test_lifecycle.py's `inputs is not None` gate), so no other run can be
            # attached to this record and there is nothing left for this check to protect. Without
            # the None guard, catching the ls-files expiry above would just relocate the false
            # failure: one expiry on either side of the wait, and a healthy run dies here instead.
            if (current_inputs is not None and rec['inputFingerprint'] is not None
                    and current_inputs != rec['inputFingerprint']):
                raise RuntimeError('inputs changed while waiting; retry with fresh identity')
        env = dict(os.environ)
        env['GANTRY_TEST_RUN'] = rec['runId']
        env['GANTRY_TEST_STATE'] = str(root)
        capability = secrets.token_hex(32)
        env['GANTRY_TEST_CAPABILITY'] = capability
        rec['ownershipDigest'] = hashlib.sha256(capability.encode()).hexdigest()
        with (directory / 'stdout.log').open('ab', buffering=0) as out, \
                (directory / 'stderr.log').open('ab', buffering=0) as err:
            # The private control pipe gates execution until identity is durable. Original
            # stdin is inherited separately: executable heredocs must never become empty input.
            control_read, control_write = os.pipe()
            try:
                child = subprocess.Popen([sys.executable, __file__, '--child', str(control_read)],
                                         cwd=spec['cwd'], env=env, stdin=spec.get('stdinFd', 0),
                                         stdout=out, stderr=err, pass_fds=(control_read,),
                                         start_new_session=True)
            except BaseException:
                os.close(control_write)
                raise
            finally:
                os.close(control_read)
                if 'stdinFd' in spec:
                    os.close(spec['stdinFd'])
            table = snapshot()
            who = identity(child.pid, table)
            # Even an immediate shell exit may leave children in the session we created.
            known.update({pid: identity(pid, table) for pid, row in table.items()
                          if row['group'] == child.pid and not row['zombie']})
            rec.update(child=who, stage='running', processGroup=child.pid)
            atomic(directory / 'run.json', rec)
            with os.fdopen(control_write, 'wb') as control:
                control.write(json.dumps(spec['argv']).encode())
            active = time.monotonic()
            delay = .1
            stall = 0.0 if rec.get('mode') == 'watch' else stall_secs()
            mark, progressed, probe = None, active, active
            while child.poll() is None:
                table = snapshot()
                descendants(who, known, table)
                observed = sorted(known.values(), key=lambda item: item['pid'])
                if rec.get('descendants') != observed:
                    rec['descendants'] = observed
                    atomic(directory / 'run.json', rec)
                reason = interrupted(table)
                if reason:
                    reason += ' during execution'
                    break
                now = time.monotonic()
                if stall and now >= probe:
                    probe = now + min(30.0, stall / 4)
                    try:
                        size = sum((directory / n).stat().st_size for n in ('stdout.log', 'stderr.log'))
                        cpu = cpu_seconds(stall_pids(rec, known, table))
                    except (OSError, ValueError, subprocess.SubprocessError):
                        size, cpu = None, 0.0  # unmeasurable is progress: a cost guard fails open
                    if mark is None or size != mark[0] or cpu - mark[1] >= stall * STALL_CPU_RATE:
                        mark, progressed = (size, cpu), now
                    elif now - progressed >= stall:
                        hung = (f'hung: no output and no CPU time in the owned process tree for '
                                f'{int(now - progressed)}s (GANTRY_TEST_STALL_SECS)')
                        break
                    else:  # a process exiting lowers the sum: rebase so its successors still count
                        mark = (size, min(cpu, mark[1]))
                time.sleep(delay)
                delay = min(delay * 1.5, 1.0)
            execution = time.monotonic() - active
            rc = child.poll()
            if rc is not None:
                code = rc if rc >= 0 else 128 - rc
                outcome = 'completed' if rc >= 0 and rc != 125 else 'incomplete'
                reason = ('' if outcome == 'completed' else
                          'nested command incomplete' if rc == 125 else 'command terminated by signal')
            cleanup_start = time.monotonic()
            table = snapshot()
            descendants(who, known, table)
            known.update({pid: identity(pid, table) for pid, row in table.items()
                          if row['group'] == child.pid and not row['zombie']})
            known.update(capability_descendants(rec, table))
            if child.poll() is None or any(alive(p, table) for p in known.values()):
                # Name the stragglers: "descendants were still running" alone sends the reader
                # through every part that backgrounds a process to find the one that leaked.
                stragglers = [p for p in known.values() if alive(p, table)]
                names = [n.strip() for n in subprocess.run(
                    ['ps', '-o', 'pid=,command=', '-p', ','.join(str(p['pid']) for p in stragglers)],
                    capture_output=True, text=True).stdout.split('\n') if n.strip()]
                # Match BUILD_DAEMON on the FULL command line: a JVM's main class sits past its
                # -X flags and classpath, well beyond the 120 chars the reason keeps.
                leaked = [n for n in names if not BUILD_DAEMON.search(n)]
                if (child.poll() is None or leaked) and not (hung and rc is None):
                    outcome, code = 'incomplete', 125
                    reason = reason or ('command exited while owned descendants were still running: '
                                        + '; '.join(n[:120] for n in (leaked or names)))
                stopped = list(terminate(who, known, ownership=rec).values())
            child.wait(timeout=3)
            cleanup = time.monotonic() - cleanup_start
            remaining = [p for p in stopped if alive(p)]
            if remaining:
                raise RuntimeError('owned descendants remain; workspace remains blocked')
            if hung and rc is None:  # it exited by itself inside the probe: that verdict stands
                outcome, code, reason = 'completed', STALL_EXIT, hung
                print('test lifecycle: ' + hung, file=sys.stderr)
    except Exception as e:
        outcome, code, reason = 'incomplete', 125, (hung + '; ' if hung else '') + str(e)
        if child is not None:
            try:
                stopped = list(terminate(rec.get('child'), known, ownership=rec).values())
                child.wait(timeout=3)
            except Exception:
                rec['stage'] = 'cleanup-refused'
                atomic(directory / 'run.json', rec)
                return 125  # no terminal result: reconciliation must refuse rather than race
    finally:
        if (admitted and token) or acquired:
            import testq
            testq.release(token or acquired[0])
    if outcome == 'incomplete':
        code = 125
    result = {k: rec.get(k) for k in ('runId', 'workspace', 'phase', 'mode',
                                     'inputFingerprint', 'inputProfile', 'commandKey')}
    result.update(outcome=outcome, exitCode=code, complete=outcome == 'completed', reason=reason,
                  logs={'stdout': str(directory / 'stdout.log'),
                        'stderr': str(directory / 'stderr.log')},
                  timings={'queue': queue, 'execution': execution, 'cleanup': cleanup,
                           'total': time.monotonic() - start})
    atomic(directory / 'result.json', result)
    return code


if __name__ == '__main__':
    if sys.argv[1] == '--child':
        try:
            with os.fdopen(int(sys.argv[2])) as control:
                command = json.load(control)
        except (ValueError, EOFError):
            sys.exit(125)
        try:
            os.execvpe(command[0], command, os.environ)
        except OSError as exc:
            # An absent/unrunnable executable is not a test verdict. Exiting 1 here was recorded
            # as a COMPLETED failure that the repair lane would spend rounds on; 125 is incomplete.
            print(f'test lifecycle: cannot execute {command[0]!r}: {exc}', file=sys.stderr)
            sys.exit(125)
    sys.exit(supervise(sys.argv[1], json.load(sys.stdin)))
