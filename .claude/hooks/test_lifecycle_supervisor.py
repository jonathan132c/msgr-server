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

# Build daemons are terminated as infrastructure; other surviving children leave the run incomplete.
BUILD_DAEMON = re.compile(r'org\.gradle\.launcher\.daemon\.bootstrap\.GradleDaemon'
                          r'|org\.jetbrains\.kotlin\.daemon\.KotlinCompileDaemon')
# Xcode's DTServiceHub outlives UI tests: an excused STRAGGLER at cleanup, never progress.
EXCUSED_STRAGGLER = re.compile(BUILD_DAEMON.pattern
                               + r'|DVTInstrumentsFoundation\.framework/Resources/DTServiceHub')

from test_lifecycle_adb import (
    device_lock_wait,
    instrumentation_wait,
    managed_adb_helper,
    prepare_managed_devices,
)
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
from test_lifecycle_xcode import managed_xcode_helper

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


# A READ-MODE PROBE is held to a shorter silence than a build or test phase (DK-68.5-FORGE,
# 2026-11-02: an agent's throwaway Electron probe sat at 0% CPU with no output for the full 900s,
# holding a build unit — STALL_SECS equals the default --timeout, so the stall rule could never
# fire first). The class is exact, not "mode read": a gate phase also runs --mode read but with
# inputProfile full-dependencies, and a device-resource run idles legitimately while a simulator
# boots outside its owned tree. Never above the general stall; 0 there still disables both.
READ_STALL_SECS = 120


def read_stall_secs():
    try:
        wanted = max(0.0, float(os.environ.get('GANTRY_TEST_READ_STALL_SECS', READ_STALL_SECS)))
    except ValueError:
        wanted = float(READ_STALL_SECS)
    general = stall_secs()
    return min(wanted, general) if general else 0.0


def is_read_probe(rec):
    return (rec.get('mode') == 'read' and rec.get('inputProfile') == 'source'
            and rec.get('resource') == 'build' and not rec.get('ui'))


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
    """The owned tree and what escaped it by double-fork — never another run's build daemon.

    Counting every live Gradle daemon let a foreign build's CPU keep a deadlocked run "alive"
    until its deadline; bounded_command() forbids daemon reuse, so a run's JVMs are its own.
    """
    return {rec['child']['pid'], *known, *capability_descendants(rec, table)}


def snapshot():
    for attempt in range(SNAPSHOT_ATTEMPTS):
        try:
            return process_table()
        except subprocess.TimeoutExpired:
            if attempt == SNAPSHOT_ATTEMPTS - 1:
                raise


def unsettled(child, known):
    """Owned pids NOT proven gone; an unreadable table returns them all (testq.retain decides)."""
    owned = {child.pid: None, **known}
    try:
        table = snapshot()
    except Exception:
        return sorted(owned)
    return sorted(pid for pid, who in owned.items()
                  if (alive(who, table) if who else pid in table and not table[pid]['zombie']))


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
    managed_helpers = []
    execution = cleanup = 0.0
    queue = 0.0
    outcome, code, reason = 'incomplete', 125, 'supervisor interrupted'
    hung = None
    ui_refusal = None
    settled = False  # the owned tree is PROVEN gone; only then may the queue slot be released
    cancelled = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda s, _f: cancelled.append(s))
    try:
        table = snapshot()
        rec['supervisor'] = identity(table=table)
        if not rec['supervisor']:
            raise RuntimeError('cannot establish supervisor identity')
        atomic(directory / 'run.json', rec)
        from test_resources import queue_seconds
        resource = spec.get('resource')
        def verify_host():
            if spec.get('hostPolicy') is not None:
                from test_host import host_policy
                if (resource != 'build' or not isinstance(spec['hostPolicy'], str)
                        or host_policy(spec['argv'], spec['cwd'], rec['workspace']) != spec['hostPolicy']):
                    raise ValueError('registered host command contract changed before execution')
        verify_host()
        limit = start + queue_seconds() + 5 if resource else (
            start + spec['timeout'] if spec['timeout'] else float('inf'))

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
                elif rec.get('stage') != 'workspace-wait':
                    rec['stage'] = 'workspace-wait'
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
                    from test_resources import pool_for
                    pool = pool_for(resource, spec['argv'], host=spec.get('hostPolicy') is not None)
                    acquired.append(testq.acquire(label, cancel=cancel_admission, resource=resource,
                                                  ui=spec.get('ui'), workspace=rec['workspace'],
                                                  argv=spec['argv'], cwd=spec['cwd'], pool=pool))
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
                if spec.get('ui') and isinstance(admission_errors[0], ValueError):
                    ui_refusal = str(admission_errors[0])  # testq.acquire re-verifies the UI claim
                raise admission_errors[0]
            token = acquired[0] if acquired else None
            admitted = True
            if spec.get('ui'):
                # Old acquisition code sees resource=device as an unlimited umbrella.
                # A UI-only child must never inherit that legacy capability.
                os.environ.pop('TESTQ_TOKEN', None)
            elif token and token != testq.SENTINEL_INHERITED:
                os.environ['TESTQ_TOKEN'] = token
            else:
                inherited = os.environ.get('TESTQ_TOKEN', '').strip()
                if inherited == testq.SENTINEL_INHERITED or not testq._token_is_live(inherited):
                    os.environ.pop('TESTQ_TOKEN', None)
        why = interrupted()
        if why:
            raise TimeoutError(why + ' during admission')
        if spec.get('ui') or spec.get('uiProducer'):
            from test_ui import verify_ui
            try:
                verify_ui(spec['argv'], spec['cwd'], rec['workspace'], os.environ, spec.get('ui') or spec['uiProducer'])
            except Exception as e:
                ui_refusal = str(e)  # the reason rides the receipt as `uiRefusal`, not just `reason`
                raise
        verify_host()  # outside registry/admission locks; declarations may change in the queue
        queue = time.monotonic() - start
        if resource:
            limit = time.monotonic() + spec['timeout'] if spec['timeout'] else float('inf')
        if not rec.get('inputsInherited'):  # the read-mode parent already holds this proof
            current_inputs = fingerprint(rec['workspace'],
                                         dependency_contents=rec['inputProfile'] == 'full-dependencies')
            # Only a fingerprint PAIR can witness a change. Once either side is None the answer is
            # "unknown", never "changed": without the None guard, catching the ls-files expiry
            # would just relocate the false failure — one expiry on either side of the wait, and
            # a healthy run dies here instead.
            #
            # Both branches below apply ONE waiter policy (DK-50.2, extended by DK-51.4). The
            # docstring's doctrine — failures disable joining, never authorize reuse — decides:
            #   * no new joiner: joinable false goes on disk, under the registry lock that every
            #     register() join-scan holds, BEFORE the child starts; the run itself proceeds;
            #   * ANY WAITER OTHER THAN THE CREATOR already attached (owner != rec['creator'];
            #     an unreadable waiter file counts too — we cannot prove it is ours) keeps the
            #     raise, the only answer that refuses reuse for a claim already made. Its caller
            #     retries with a fresh identity, which is what that message has always meant.
            def claimed_by_another():
                for path in directory.glob('waiter-*.json'):
                    try:
                        claim = read(path)
                    except (OSError, ValueError):
                        claim = None
                    if not isinstance(claim, dict) or claim.get('owner') != rec['creator']:
                        return True
                return False
            # A WITNESSED change (both sides known, and they differ). This used to raise
            # unconditionally, and under machine contention that was non-convergent (DK-51.4):
            # a waiter that waited out TESTQ_WAIT_MAX and printed RUNNING ANYWAY then died 125,
            # because a live workspace changes during a 34s wait — and nothing retries that
            # message; a retry would re-queue, re-wait under the same contention, and give the
            # inputs another window to change. The raise existed for the reuse hazard (a joiner
            # served a result fingerprinted with inputs the run never saw), and joinable false
            # removes it for a creator-only claim. The run proceeds on the CURRENT inputs, so the
            # record now says so: a nested read-mode child inherits this fingerprint as proof
            # (test_lifecycle.py's `inputsInherited`), and the stale one would be a false proof.
            if (current_inputs is not None and rec['inputFingerprint'] is not None
                    and current_inputs != rec['inputFingerprint']):
                with locked(root):
                    if claimed_by_another():
                        raise RuntimeError('inputs changed while waiting; retry with fresh identity')
                    rec['inputFingerprint'] = current_inputs
                    rec['joinable'] = False
                    atomic(directory / 'run.json', rec)
            # "Unknown" is NOT harmless on both sides, though (DK-50.2, PR #420's adversarial
            # review). A None stored at registration forfeited joining there (test_lifecycle.py's
            # `inputs is not None` gate), so nothing can be attached. But when registration
            # proved X and only THIS re-proof expired, run.json still advertises X with joinable
            # true, register() keeps attaching joiners until result.json lands, and they would be
            # served a run that never re-proved its inputs as an X-fingerprinted result.
            if current_inputs is None and rec['inputFingerprint'] is not None:
                with locked(root):
                    if claimed_by_another():
                        raise RuntimeError('inputs changed while waiting; retry with fresh identity')
                    rec['joinable'] = False
                    atomic(directory / 'run.json', rec)
        env = dict(os.environ)
        env.pop('GANTRY_TEST_HOST_POLICY', None)
        env['GANTRY_TEST_RUN'] = rec['runId']
        env['GANTRY_TEST_STATE'] = str(root)
        capability = secrets.token_hex(32)
        env['GANTRY_TEST_CAPABILITY'] = capability
        rec['ownershipDigest'] = hashlib.sha256(capability.encode()).hexdigest()
        try:  # a killed JVM's leaked AGP reservation makes every later managed-device run poll forever
            if prepare_managed_devices(spec['argv'], env):
                print('test lifecycle: reset a stale Android managed-device count (no live consumer)',
                      file=sys.stderr)
        except (OSError, ValueError, subprocess.SubprocessError) as e:
            print(f'test lifecycle: managed-device recovery refused: {e}', file=sys.stderr)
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
            # lastProgressAt (wall clock) lets a reader show silence by the rule that kills a hung
            # run, not log mtime; command (bounded argv) names the run. DK-59.1-FORGE.
            rec.update(child=who, stage='running', processGroup=child.pid, lastProgressAt=time.time(),
                       command=' '.join(str(a) for a in spec['argv'])[:200])
            atomic(directory / 'run.json', rec)
            with os.fdopen(control_write, 'wb') as control:
                control.write(json.dumps(spec['argv']).encode())
            active = time.monotonic()
            delay = .1
            stall = (0.0 if rec.get('mode') == 'watch'
                     else read_stall_secs() if is_read_probe(rec) else stall_secs())
            mark, progressed, probe, output_at = None, active, active, active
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
                    if mark is None or size != mark[0]:
                        output_at = now
                    # Polling a device burns CPU, so only output silence + a process proof names it.
                    if size is not None and now - output_at >= stall:
                        owned = {child.pid: who, **known}
                        if device_lock_wait(spec['argv'], owned):
                            hung = 'hung: no output while waiting on the Android managed-device lock'
                            break
                        if instrumentation_wait(spec['argv'], owned):
                            hung = 'hung: no output while an instrumented test runs on the device'
                            break
                    if mark is None or size != mark[0] or cpu - mark[1] >= stall * STALL_CPU_RATE:
                        if mark is not None:  # the first probe is the baseline, not progress
                            rec['lastProgressAt'] = time.time()
                            atomic(directory / 'run.json', rec)
                        mark, progressed = (size, cpu), now
                    elif now - progressed >= stall:
                        hung = (f'hung: no output and no CPU time in the owned process tree for '
                                f'{int(now - progressed)}s '
                                f'({"GANTRY_TEST_READ_STALL_SECS" if is_read_probe(rec) else "GANTRY_TEST_STALL_SECS"})')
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
            managed_helpers = []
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
                listing = subprocess.run(
                    ['ps', '-o', 'pid=,command=', '-p', ','.join(str(p['pid']) for p in stragglers)],
                    capture_output=True, text=True)
                commands = {}
                if listing.returncode == 0:
                    for line in listing.stdout.splitlines():
                        fields = line.strip().split(None, 1)
                        if len(fields) == 2 and re.fullmatch(r'[1-9][0-9]*', fields[0]):
                            pid = int(fields[0])
                            if pid in commands:
                                raise RuntimeError('ambiguous straggler command listing')
                            commands[pid] = line.strip()
                names = [commands.get(p['pid'], str(p['pid']) + ' (command unreadable)')
                         for p in stragglers]
                helpers = {p['pid']: value for p in stragglers
                           if (value := (managed_xcode_helper(p, known)
                                         or managed_adb_helper(p, known, rec['workspace']))) is not None}
                # Match on the FULL command line: a JVM's main class sits past its
                # -X flags and classpath, well beyond the 120 chars the reason keeps.
                leaked = [name for p, name in zip(stragglers, names, strict=True)
                          if p['pid'] not in helpers and not EXCUSED_STRAGGLER.search(name)]
                managed_helpers = list(helpers.values())
                if (child.poll() is None or (leaked and not spec.get('drainChildren'))) and not (hung and rc is None):
                    outcome, code = 'incomplete', 125
                    reason = reason or ('command exited while owned descendants were still running: '
                                        + '; '.join(n[:120] for n in (leaked or names)))
                stopped = list(terminate(who, known, ownership=rec).values())
            child.wait(timeout=3)
            cleanup = time.monotonic() - cleanup_start
            managed_identities = [{'pid': h['pid'], 'start': h['start']} for h in managed_helpers]
            remaining = [p for p in stopped + managed_identities if alive(p)]
            if remaining:
                raise RuntimeError('owned descendants remain; workspace remains blocked')
            settled = True
            for helper in managed_helpers:
                helper['cleanup'] = 'verified-gone'
            if hung and rc is None:  # it exited by itself inside the probe: that verdict stands
                outcome, code, reason = 'completed', STALL_EXIT, hung
                print('test lifecycle: ' + hung, file=sys.stderr)
    except Exception as e:
        managed_helpers = []
        outcome, code, reason = 'incomplete', 125, (hung + '; ' if hung else '') + str(e)
        if spec.get('resource') and child is None:
            queue = time.monotonic() - start
        if child is not None:
            try:
                stopped = list(terminate(rec.get('child'), known, ownership=rec).values())
                child.wait(timeout=3)
            except Exception:
                rec['stage'] = 'cleanup-refused'
                atomic(directory / 'run.json', rec)
                return 125  # no terminal result: reconciliation must refuse rather than race
    finally:
        try:
            ui_selection = None
            if child is not None and (spec.get('ui') or spec.get('uiProducer')):
                from test_ui import selection_snapshot
                ui_selection = selection_snapshot(spec.get('ui') or spec['uiProducer'], rec['runId'])
        finally:
            if (admitted and token) or acquired:
                import testq
                # THE SLOT OUTLIVES AN UNPROVEN CLEANUP (DK-44.5-FORGE): the queue is machine-wide, so
                # releasing beside a still-running build hands its capacity to the next gate.
                left = [] if settled or child is None else unsettled(child, known)
                if left:
                    print(f'test lifecycle: cleanup unproven — the test slot stays held until owned '
                          f'pid(s) {left} exit', file=sys.stderr)
                    testq.retain(token or acquired[0], left)
                else:
                    testq.release(token or acquired[0])
    if outcome == 'incomplete':
        code = 125
    result = {k: rec.get(k) for k in ('runId', 'workspace', 'phase', 'mode',
                                     'inputFingerprint', 'inputProfile', 'commandKey')}
    result.update(resource=spec.get('resource'), ui=spec.get('ui'), uiProducer=spec.get('uiProducer'), uiSelection=ui_selection, uiRefusal=ui_refusal, executionStarted=child is not None,
                  reasonCode=('waiting-for-capacity' if child is None and
                              reason.startswith('waiting-for-capacity:') else None),
                  managedHelpers=managed_helpers, outcome=outcome, exitCode=code, complete=outcome == 'completed', reason=reason,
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
