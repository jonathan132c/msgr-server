#!/usr/bin/env python3
"""Own test/setup processes across callers, retries and workspaces; never cache a finished run.

CLI preserves stdout and stderr independently. Exit 125 means no complete verdict. Lifecycle
state is private, durable, and contains identity hashes, never the command's environment.
"""
import argparse
import hashlib
import json
import os
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path

try:
    from test_host import MARKER, host_policy, prepare_host
    from test_lifecycle_state import (
        alive,
        atomic,
        below,
        capability_descendants,
        dependency_trees,
        fingerprint,
        identity,
        locked,
        logical_orders,
        process_table,
        read,
        records,
        root_dir,
        terminate,
        waiter_alive,
        waiter_identity,
    )
    from test_lifecycle_state import (
        workspace as canonical_workspace,
    )
    from test_resources import (
        bounded_command,
        host_tool,
        mobile_workspace,
        npm_setup,
        queue_seconds,
        resource_for,
    )
except ImportError as exc:
    if __name__ == "__main__":
        print(f"test lifecycle: supervisor dependencies unavailable ({exc})", file=sys.stderr)
        sys.exit(125)
    raise


def gate_workers():
    """The worker ceiling a gate phase hands its test runner (GANTRY_GATE_WORKERS): half the
    host, floor 2."""
    return max(2, (os.cpu_count() or 2) // 2)


def gate_environment():
    """THE gate environment (DK-55.2-FORGE): {KEY: VALUE} a gate phase's child env carries on
    top of its launcher's, derived from the running host. Defined HERE, in the lifecycle every
    scaffolded repo receives byte-for-byte at .claude/hooks/, so it has one definition and
    every caller runs it: the kit's gate launcher (gate_runtime.gate_environment ->
    gate_advisory._launch), `gate_runtime.py --env`, and the starter CI templates'
    `python3 .claude/hooks/test_lifecycle.py gate-env` — never a hardcoded copy."""
    # Full repository phases routinely run longer than the interactive queue's 45s
    # window. Keep their FIFO place while native work finishes; execution still has
    # its own deadline and an exhausted queue remains incomplete, never a source red.
    waiting = queue_seconds()
    return {'GANTRY_GATE_WORKERS': str(gate_workers()), 'TESTQ_RESOURCE_WAIT_MAX': str(waiting)}


def authenticated(root, token, directory, table=None):
    if not token or len(token) != 32 or any(c not in '0123456789abcdef' for c in token):
        return None
    table = table if table is not None else process_table()
    rec = read(root / token / 'run.json')
    if (rec and rec['workspace'] == directory and alive(rec.get('supervisor'), table)
            and alive(rec.get('child'), table)
            and below(os.getpid(), rec['child']['pid'], table)
            and not read(root / token / 'result.json')):
        return rec
    return None


def owned(workspace, mode, phase, *, caller_pid=None):
    rec = authenticated(root_dir(), os.environ.get('GANTRY_TEST_RUN'),
                        canonical_workspace(workspace))
    return bool(rec and rec['mode'] == mode and rec['phase'] == phase
                and rec.get('child') == identity(caller_pid or os.getpid()))


# The follower poll loop's own (short) share of the registry lock — see supervise() below.
FOLLOWER_LOCK_WAIT = 1.0


def prune(root, max_age=24 * 3600):
    """Completed runs older than a day leave the registry. Nothing else bounds it: 682 dirs
    (14 MB) accrued in 3.6h of golden runs, and every register() and every blocked supervisor's
    conflict() poll reads each run.json — a slow lock first, then a timed-out one. A receipt a
    baseline still compares against is hours old at most; evidence bundles copy receipts out.
    Stats only, no parse (a run's directory IS its runId): this runs under the registry lock."""
    now, live = time.time(), set()
    for directory in [path.parent for path in root.glob('*/run.json')]:
        try:
            finished = (directory / 'result.json').stat().st_mtime
        except OSError:
            live.add(directory.name)
            continue
        if now - finished > max_age:
            shutil.rmtree(directory, ignore_errors=True)
        else:
            live.add(directory.name)
    path = root / 'intent-order.json'
    data = read(path)
    if data and isinstance(data.get('runs'), dict) and set(data['runs']) - live:
        atomic(path, {**data, 'runs': {k: v for k, v in data['runs'].items() if k in live}})


def stale(directory, rec, table):
    if read(directory / 'result.json'):
        return
    supervisor = rec.get('supervisor') or rec.get('creator')
    # OWNER LIVENESS IS ASKED DIRECTLY, NEVER THROUGH THE SNAPSHOT. `table` is now taken
    # BEFORE the registry lock (so `ps` is not held across it), which means by the time this
    # runs the snapshot is as old as the caller's lock wait. A stale snapshot is wrong in BOTH
    # directions here, and both are damaging: read as ALIVE, a dead producer is never given its
    # result.json, so a joiner attaches to a corpse and times out at 125 (caught by
    # 00c-suite-lock's concurrent opt-out row); read as DEAD, a producer that registered during
    # the wait would be TERMINATED out from under its owner.
    #
    # identity(pid) with no table is a direct per-pid syscall — no fork, no `ps` — so asking
    # exactly, once, for the one pid whose answer decides this costs nothing worth holding a
    # lock over. `table` is still right for descendant ENUMERATION below: that runs only after
    # the owner is known dead, and a dead owner spawns nothing new.
    if alive(supervisor):
        return
    known = {p['pid']: p for p in rec.get('descendants', [])}
    known.update(capability_descendants(rec, table))
    child = rec.get('child')
    if child or known:
        stopped = terminate(child, known, ownership=rec)
        if any(alive(p) for p in stopped.values()):
            raise RuntimeError('ambiguous or unreaped prior test ownership')
    result = {k: rec.get(k) for k in ('runId', 'workspace', 'phase', 'mode',
                                     'inputFingerprint', 'inputProfile', 'commandKey')}
    result.update(outcome='incomplete', complete=False, exitCode=125,
                  reason='supervisor died before recording a terminal result',
                  logs={'stdout': str(directory / 'stdout.log'),
                        'stderr': str(directory / 'stderr.log')}, timings={})
    atomic(directory / 'result.json', result)


def key_for(argv, cwd, env, phase, mode, inputs):
    # Only validated inheritance variables may differ without changing execution semantics.
    selected = {k: v for k, v in env.items() if k not in ('GANTRY_TEST_RUN',)}
    runtime = []
    executable = shutil.which(argv[0], path=env.get('PATH'))
    for value in [executable, *argv[1:]]:
        if value and Path(value).is_absolute() and Path(value).is_file():
            runtime.append((value, hashlib.sha256(Path(value).read_bytes()).hexdigest()))
    payload = [argv, cwd, selected, phase, mode, inputs, sys.executable, sys.version, runtime]
    return hashlib.sha256(json.dumps(payload, sort_keys=True).encode()).hexdigest()


JOIN_MISS = 75


class JoinUnavailable(Exception):
    """No matching live producer; join-only callers must acquire serialization before retry."""


def register(argv, cwd, env, timeout, mode, phase, workspace, admission, exact_inputs,
             resource=None, drain_children=False, join_only=False, ui=None, ui_producer=None):
    root = root_dir(env.get('GANTRY_TEST_STATE'))
    table = process_table()
    waiter = waiter_identity(table)
    owner = waiter["owner"]
    if not owner:
        raise RuntimeError('cannot establish caller identity')
    parent = authenticated(root, env.get('GANTRY_TEST_RUN'), workspace, table)
    ancestors = ([parent['runId'], *parent.get('ancestors', [])] if parent else [])
    if mode == 'mutate' and any((read(root / a / 'run.json') or {}).get('mode')
                                in ('read', 'watch') for a in ancestors):
        raise RuntimeError('nested setup cannot upgrade an active test consumer to a mutation')
    profile = 'full-dependencies' if exact_inputs else 'source'
    # A launch nested inside a read-mode parent runs on the tree that parent already verified at
    # its own admission and, by its mode, cannot have changed since. Re-hashing it (twice: here and
    # at the supervisor's re-check) is what made the golden suite's self-tests, which nest the
    # wrapper dozens of times per part, 10-50x slower on a loaded box than on CI.
    inherited = bool(parent and parent.get('mode') == 'read' and parent.get('inputProfile') == profile
                     and parent.get('inputFingerprint') is not None)
    inputs = parent['inputFingerprint'] if inherited else fingerprint(workspace, dependency_contents=exact_inputs)
    # Streams/terminals are live inputs whose contents and read positions are unproven. Only
    # /dev/null has identical immutable semantics across callers; never consume stdin to guess.
    stdin_stat = os.fstat(0)
    empty_stdin = stat.S_ISCHR(stdin_stat.st_mode) and stdin_stat.st_rdev == os.stat(os.devnull).st_rdev
    joinable = empty_stdin and (exact_inputs or not dependency_trees(workspace))
    command_key = key_for([*argv, 'admission-policy', str(admission), str(resource), json.dumps(ui, sort_keys=True), json.dumps(ui_producer, sort_keys=True), str(timeout), str(drain_children)], cwd, env, phase, mode, inputs)
    caller = uuid.uuid4().hex
    # SNAPSHOT BEFORE THE LOCK. process_table() shells out to `ps -axo` and allows itself 15s
    # (see its own comment) because a loaded box occasionally needs it — so holding the
    # registry lock across it lets one caller outlast every waiter's budget. Freshness is why
    # it was re-taken here, and freshness is preserved: the snapshot is retaken immediately
    # before acquiring the lock rather than reusing the one from the top of register(), so it
    # is as current as it ever was. The only thing that changes is WHO pays for the wait —
    # this caller, outside the lock, instead of everyone queued behind it.
    table = process_table()
    with locked(root):
        prune(root)
        logical_orders(root)  # migrate existing reservations before publishing a new intent
        for directory, other in records(root, active=True):
            if other['workspace'] != workspace:
                continue
            stale(directory, other, table)
            # BOTH sides must be joinable: a /dev/null joiner attaching to a producer that was
            # fed a pipe would read that producer's private stdin-driven output as its own.
            if (joinable and other.get('joinable') and inputs is not None and mode == 'read'
                    and not parent
                    and other.get('inputProfile') == profile
                    and other['runId'] not in ancestors and other['commandKey'] == command_key
                    and not read(directory / 'result.json')):
                atomic(directory / ('waiter-' + caller + '.json'), waiter)
                return directory, caller
        if join_only:
            # Lookup and attachment share this registry lock. A miss, including a producer
            # that just completed, can NEVER fall through into a new producer registration.
            raise JoinUnavailable
        run_id = uuid.uuid4().hex
        directory = root / run_id
        directory.mkdir(mode=0o700)
        rec = dict(runId=run_id, workspace=workspace, phase=phase, mode=mode, created=time.time(),
                   creator=owner, supervisor=None, child=None, stage='starting',
                   inputFingerprint=inputs, inputsInherited=inherited, commandKey=command_key,
                   ancestors=ancestors, inputProfile=profile, joinable=joinable, resource=resource, ui=ui, uiProducer=ui_producer)
        if env.get(MARKER):
            rec['hostPolicy'] = env[MARKER]
        atomic(directory / 'run.json', rec)
        rec['logicalOrder'] = logical_orders(root)[run_id]
        atomic(directory / 'run.json', rec)
        atomic(directory / ('waiter-' + caller + '.json'), waiter)
        for name in ('stdout.log', 'stderr.log'):
            (directory / name).touch(mode=0o600)
        stdin_fd = os.dup(0)
        spec = dict(argv=argv, cwd=cwd, timeout=timeout, admission=admission, phase=phase,
                    stdinFd=stdin_fd, resource=resource, ui=ui, uiProducer=ui_producer, drainChildren=drain_children)
        if env.get(MARKER):
            spec['hostPolicy'] = env[MARKER]
        try:
            supervisor = subprocess.Popen([sys.executable, str(Path(__file__).with_name(
                'test_lifecycle_supervisor.py')), str(directory)], stdin=subprocess.PIPE,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
                pass_fds=(stdin_fd,), start_new_session=True)
        finally:
            os.close(stdin_fd)
        # Stamp supervisor identity before publishing the launch: a SIGKILLed creator cannot
        # leave an untracked supervisor. The supervisor also stamps itself when it reads stdin.
        rec['supervisor'] = identity(supervisor.pid)
        atomic(directory / 'run.json', rec)
        supervisor.stdin.write(json.dumps(spec).encode())
        supervisor.stdin.close()
        # Retain and reap the detached owner even when this API lives in a long-lived process.
        threading.Thread(target=supervisor.wait, daemon=True).start()
        return directory, caller


def supervised_run(argv, *, cwd=None, env=None, timeout=900, mode='read', phase='command',
                   result_path=None, admission=False, capture_output=False, text=False,
                   workspace=None, exact_inputs=False, resource=None, drain_children=False,
                   join_only=False, infer_resource=True):
    """CompletedProcess plus .lifecycle; incomplete is exit 125 (never TimeoutExpired)."""
    requested_cwd = Path(cwd or os.getcwd()).absolute()
    requested_workspace = workspace or requested_cwd
    cwd = str(requested_cwd.resolve())
    env = dict(os.environ if env is None else env)
    env.pop(MARKER, None)
    workspace = canonical_workspace(workspace or cwd)
    if mode not in ('read', 'mutate', 'orchestrate', 'watch'):
        raise ValueError('unknown test lifecycle mode')
    if timeout is None:
        timeout = 900
    if timeout < 0 or (timeout == 0 and mode not in ('watch', 'orchestrate')):
        raise ValueError('only explicitly owned watch/orchestrate runs may have no deadline')
    # A watch is a long-lived server, not a bounded test: admitted, it holds a queue slot for
    # its whole life. Two `npm run dev` servers held 2 of 3 slots for 20h, so every real suite
    # waited out TESTQ_WAIT_MAX and then bypassed — all of the delay, none of the bound.
    # Trusted metadata controllers can opt out of argv inference through the Python API.
    # Their paths may contain native tool names; the CLI retains inference unconditionally.
    # A direct npm install cannot need a simulator once lifecycle scripts are disabled.
    # Normalize conservative agent requests too; otherwise they still block native builds.
    host = (host_policy(argv, requested_cwd, requested_workspace, env=env)
            if infer_resource and mode != 'watch' else None)
    if host:
        argv, env = prepare_host(argv, cwd, env)
        resource = 'build'
        env[MARKER] = host
        for name in ('GANTRY_GATE_WORKERS', 'SELFTEST_J', 'RUNSH_J'):
            if name == 'GANTRY_GATE_WORKERS' or name in env:
                try:
                    workers = int(env.get(name, gate_workers()))
                except (ValueError, TypeError):
                    workers = gate_workers()
                env[name] = str(max(1, min(workers, gate_workers())))
    elif infer_resource and mode != 'watch' and npm_setup(argv):
        if '--ignore-scripts' not in argv:
            argv = [*argv, '--ignore-scripts']
        resource = 'build'
    if not host:
        resource = None if mode == 'watch' else (
            resource_for(argv, resource) if infer_resource and resource != 'device' else resource)
    if resource:
        argv, env = bounded_command(argv, env)
    ui = ui_producer = None
    ui_refusal = []  # why a canonical UI runner could not be pinned -> receipt `uiRefusal`
    if resource == 'device' and mode == 'read':
        from test_ui import prepare_ui
        argv, ui = prepare_ui(argv, cwd, workspace, env, ui_refusal)
        if ui and ui.get('version') == 4:
            ui_producer, ui = ui, None  # execution proof; keep opaque device admission
    # A device reservation is exclusive (both units of the pool). A workspace that cannot boot a
    # simulator or emulator (web, desktop, server) has nothing to protect, so an opaque script
    # there takes one build unit instead of queuing behind a real UI run — unless the command
    # names a device tool (appium, simctl, emulator) or UI admission recognised a canonical UI
    # producer above. The guard tells agents to reserve the device for every opaque script;
    # MSGR-13.2-DESKTOP's `npm run probe` waited behind an iOS suite for most of an hour that way.
    # A known lint tool (test_resources.HOST_TOOLS) reads sources in ANY workspace, mobile included.
    if (resource == 'device' and infer_resource and not host and mode != 'watch'
            and ui is None and ui_producer is None
            and (not mobile_workspace(workspace) or host_tool(argv)) and resource_for(argv) != 'device'):
        resource = 'build'
    admission = (admission or bool(resource)) and mode != 'watch'
    directory = caller = None
    output = [bytearray(), bytearray()]
    positions = [0, 0]
    cancelled = []
    handlers = {}
    started = time.monotonic()
    limit = started + timeout + (queue_seconds(env) + 30 if resource else 0) if timeout else float('inf')
    try:
        # Handlers FIRST: register() spawns the supervisor (and so the child) and may wait on
        # admission, so a TERM landing inside it used to take the default action — the waiter
        # died 143 with its producer already running, exactly the orphan a cancellation must
        # never leave. Installed here, that TERM is recorded and the loop below turns it into
        # an owned cancellation and an honest incomplete (125).
        for sig in (signal.SIGTERM, signal.SIGINT):
            try:
                handlers[sig] = signal.signal(sig, lambda s, _f: cancelled.append(s))
            except ValueError:  # embedded caller in a thread: host owns signal delivery
                pass
        try:
            directory, caller = register(list(argv), cwd, env, timeout, mode, phase, workspace,
                                         admission, exact_inputs, resource, drain_children, join_only, ui, ui_producer)
        except JoinUnavailable:
            if cancelled:
                raise RuntimeError('cancelled during producer lookup') from None
            raise
        def drain():
            for i, name in enumerate(('stdout.log', 'stderr.log')):
                with (directory / name).open('rb') as stream:
                    stream.seek(positions[i])
                    chunk = stream.read()
                positions[i] += len(chunk)
                if capture_output:
                    output[i].extend(chunk)
                elif chunk:
                    target = sys.stdout if i == 0 else sys.stderr
                    target.buffer.write(chunk)
                    target.buffer.flush()

        while True:
            drain()
            result = read(directory / 'result.json')
            if result:
                # Producer closed both logs before atomically publishing its terminal result.
                drain()
                break
            if cancelled or time.monotonic() >= limit:
                (directory / ('waiter-' + caller + '.json')).unlink(missing_ok=True)
                # A cancelled joiner must not cancel another live waiter's producer.
                if not any(waiter_alive(read(p), process_table())
                           for p in directory.glob('waiter-*.json')):
                    cleanup_limit = time.monotonic() + 5
                    while time.monotonic() < cleanup_limit:
                        if read(directory / 'result.json'):
                            break
                        time.sleep(.1)
                drain()  # include cancellation diagnostics emitted during owner cleanup
                result = dict(runId=directory.name, workspace=workspace, phase=phase, mode=mode,
                              outcome='incomplete', complete=False, exitCode=125,
                              reason='caller interrupted or deadline expired',
                              logs={'stdout': str(directory / 'stdout.log'),
                                    'stderr': str(directory / 'stderr.log')}, timings={})
                break
            rec = read(directory / 'run.json')
            # A living supervisor owns discovery. A follower needs only its exact kernel
            # identity; enumerate and reconcile under the lock only after that owner dies.
            if not alive(rec.get('supervisor') or rec.get('creator')):
                # Snapshot first, then lock (see register()): this runs in a poll loop, so
                # holding the registry lock across `ps` here is the same starvation with a
                # higher duty cycle.
                table = process_table()
                # A POLL LOOP MUST NOT INHERIT THE ADMISSION BUDGET. Every other caller waits
                # LOCK_WAIT_SECS because it has exactly one chance; this one comes back in
                # 100ms, and the loop it sits in is what streams output and notices the
                # caller's own cancellation/deadline. Blocking a full admission budget here
                # would defer that check by the whole wait for no gain — the reap is not
                # urgent, and whoever holds the lock is very likely reaping it already.
                # A busy lock is therefore "try again next tick", never a verdict: the
                # TimeoutError is swallowed HERE rather than escaping to the handler below,
                # which would turn contention into an incomplete/125 the caller reads as a
                # gate that never ran.
                try:
                    with locked(directory.parent, timeout=FOLLOWER_LOCK_WAIT):
                        stale(directory, rec, table)
                except TimeoutError:
                    pass
            time.sleep(.1)
    except (OSError, RuntimeError, TimeoutError, ValueError, subprocess.SubprocessError) as exc:
        result = dict(outcome='incomplete', complete=False, exitCode=125, reason=str(exc),
                      workspace=workspace, phase=phase, mode=mode, timings={})
    finally:
        for sig, handler in handlers.items():
            signal.signal(sig, handler)
        if directory and caller:
            (directory / ('waiter-' + caller + '.json')).unlink(missing_ok=True)
    if ui_refusal and not result.get('uiRefusal'):  # as observed by THIS controller (a joined unpinned
        # producer has the same post-prepare command key, so it was unpinned in the same window)
        result['uiRefusal'] = '; '.join(ui_refusal)
    if result_path:
        atomic(Path(result_path), result)
    completed = subprocess.CompletedProcess(argv, result['exitCode'],
        (bytes(output[0]).decode(errors='replace') if text else bytes(output[0])) if capture_output else None,
        (bytes(output[1]).decode(errors='replace') if text else bytes(output[1])) if capture_output else None)
    completed.lifecycle = result
    return completed


def reconcile(workspace, cancel=False, timeout=30):
    root = root_dir()
    workspace = canonical_workspace(workspace)
    limit = time.monotonic() + timeout
    while True:
        active = []
        table = process_table()  # snapshot before the lock, as register() does
        # BOUND THE WAIT BY OUR OWN REMAINING BUDGET, not by the registry default. reconcile()
        # promises to return within `timeout`; LOCK_WAIT_SECS is now longer than the 30s
        # default callers pass here, so an unqualified wait could blow straight through the
        # deadline this loop exists to honour. A caller's budget always wins over the lock's.
        with locked(root, timeout=max(0.1, limit - time.monotonic())):
            for directory, rec in records(root, active=True):
                if rec['workspace'] != workspace:
                    continue
                stale(directory, rec, table)
                if not read(directory / 'result.json'):
                    active.append(rec['runId'])
                    if cancel:
                        (directory / 'cancel').touch(mode=0o600)
        if not active:
            return 0
        if time.monotonic() >= limit:
            return 125
        time.sleep(.1)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest='action', required=True)
    run = sub.add_parser('run')
    run.add_argument('--workspace', default=os.getcwd())
    run.add_argument('--cwd', default=os.getcwd())
    run.add_argument('--mode', choices=['read', 'mutate', 'watch', 'orchestrate'], default='read')
    run.add_argument('--phase', default='command')
    run.add_argument('--timeout', type=float, default=900)
    run.add_argument('--result')
    run.add_argument('--admission', action='store_true')
    run.add_argument('--resource', choices=['build', 'device'])
    run.add_argument('--exact-inputs', action='store_true')
    run.add_argument('--join-only', action='store_true', help='join an exact live producer; exit 75 without a receipt on a miss')
    run.add_argument('command', nargs=argparse.REMAINDER)
    for action in ('status', 'identity', 'owned', 'reconcile'):
        p = sub.add_parser(action)
        p.add_argument('--workspace', default=os.getcwd())
        if action == 'owned':
            p.add_argument('--mode', required=True)
            p.add_argument('--phase', required=True)
        if action == 'status':
            p.add_argument('--json', action='store_true')
        if action == 'reconcile':
            p.add_argument('--cancel', action='store_true')
            p.add_argument('--timeout', type=float, default=30)
    sub.add_parser('gate-env', help='print the gate environment (KEY=VALUE lines, sorted) a '
                   'lane gate exports into a phase; CI writes it into $GITHUB_ENV at job start')
    args = parser.parse_args()
    if args.action == 'gate-env':
        for key, value in sorted(gate_environment().items()):
            print(f'{key}={value}')
        return 0
    directory = canonical_workspace(args.workspace)
    if args.action == 'run':
        command = args.command[1:] if args.command[:1] == ['--'] else args.command
        if not command:
            parser.error('run requires a command after --')
        try:
            done = supervised_run(command, cwd=args.cwd, workspace=directory, timeout=args.timeout,
                                  mode=args.mode, phase=args.phase, result_path=args.result,
                                  admission=args.admission, exact_inputs=args.exact_inputs,
                                  resource=args.resource, join_only=args.join_only)
        except JoinUnavailable:
            return JOIN_MISS  # no execution, no intermediate result for an awaiter to consume
        if done.returncode == 125:
            print('test lifecycle: ' + done.lifecycle['reason'], file=sys.stderr)
        return done.returncode
    if args.action == 'identity':
        print(json.dumps(dict(workspace=directory, inputFingerprint=fingerprint(directory))))
        return 0
    if args.action == 'reconcile':
        return reconcile(directory, args.cancel, args.timeout)
    root = root_dir()
    if args.action == 'owned':
        return 0 if owned(directory, args.mode, args.phase, caller_pid=os.getppid()) else 1
    print(json.dumps([dict(rec, result=read(d / 'result.json')) for d, rec in records(root)
                      if rec['workspace'] == directory]))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, RuntimeError, TimeoutError, ValueError, subprocess.SubprocessError) as error:
        print('test lifecycle: ' + str(error), file=sys.stderr)
        sys.exit(125)
