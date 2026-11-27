"""Pure admission decisions. Unknown/old device records stay exclusive during upgrades."""
import os
import re
import unicodedata

from testq_state import LEGACY_RUNNER_SHA256, _order_key, _VerifiedLegacyRecord


def _cores():
    try:
        n = os.cpu_count()
        return int(n) if n and n > 0 else 0
    except Exception:  # noqa — cannot-measure
        return 0


def _units_env(name, default):
    # Machine-local A/B knob (.env). A bad value — unparsable, or below the floor of 2 that a
    # managed Android run needs — keeps the DEFAULT rather than clamping to a third number that
    # only this process would see; the ceiling of 8 clamps.
    try:
        value = int(os.environ.get(name, default))
    except ValueError:
        return default
    return default if value < 2 else min(8, value)


# THREE POOLS (2026-11-19, owner): native compiles, host tests and UI runs never share a budget, so a
# suite of unit tests or a lint pass cannot queue behind a 15-minute UI run or a cold compile.
#   build — provable native compiles (swift build, xcodebuild build*, Gradle assemble/compile/build/
#           clean, npm ci): cores // 8, floor 2 (16 cores -> 2).
#   test  — every other `build` reservation: unit tests, lint/static analysis, registered host suites
#           (test_resources.pool_for decides): cores // 4, floor 2 (16 cores -> 4). DOCK-560's
#           finding (sub-5-second checks stuck behind 3-12 minute suites) is why this pool is wide.
#   ui    — iOS simulator runs: 2 (a claimed run takes 1, an opaque one takes both).
#   android — Android emulator runs: 1 (2026-11-24: one managed Android run held all `ui` units and
#           idled four iOS simulator lanes for up to 14 minutes; the platforms never share a device).
#           A device run whose platform the command does not prove takes both `ui` and `android`.
# Every process on the host computes the same values with no env in play; the TESTQ_*_UNITS .env
# knobs exist for A/B only (a per-process override split-brained the queue in the 2026-11-03 trial).
CAPACITY = {'build': _units_env('TESTQ_BUILD_UNITS', max(2, min(8, _cores() // 8))),
            'test': _units_env('TESTQ_TEST_UNITS', max(2, min(8, _cores() // 4))),
            'ui': _units_env('TESTQ_UI_UNITS', 2),
            'android': 1}


def _units(build=0, test=0, ui=0, android=0):
    return {'build': build, 'test': test, 'ui': ui, 'android': android}


def ui_claim(rec):
    claim = rec.get('ui')
    if rec.get('resource') != 'device' or not isinstance(claim, dict):
        return None
    root, paths = claim.get('workspace'), claim.get('paths')
    if not isinstance(root, str) or not os.path.isabs(root) or os.path.normpath(root) != root:
        return None
    if claim.get('version') == 3:
        native, binding = claim.get('native'), claim.get('wrapper')
        if (set(claim) != {'version', 'kind', 'scope', 'workspace', 'device', 'paths', 'native', 'wrapper'}
                or claim.get('kind') != 'canonical-ui-runner' or claim.get('scope') != 'workspace'
                or paths != [root] or not isinstance(native, dict) or native.get('version') not in (1, 2)
                or not ui_claim({'resource': 'device', 'ui': native}) or native['workspace'] != root
                or native['device'] != claim.get('device') or not isinstance(binding, dict)
                or set(binding) not in ({'script', 'script_sha256', 'python', 'policy', 'policy_sha256', 'receipt'},
                                        {'script', 'script_sha256', 'python', 'policy', 'policy_sha256', 'receipt', 'helpers'})):
            return None
        for key in ('script_sha256', 'policy_sha256'):
            if not re.fullmatch(r'[0-9a-f]{64}', str(binding.get(key, ''))):
                return None
        for key in ('script', 'policy', 'receipt', 'python'):
            path = binding.get(key)
            if (not isinstance(path, str) or not os.path.isabs(path) or os.path.normpath(path) != path
                    or key != 'python' and (path == root or os.path.commonpath([root, path]) != root)):
                return None
        if binding['receipt'] not in {os.path.join(root, part, 'ui-selection.json')
                                      for part in ('.build', 'build')}:
            return None
        if 'helpers' not in binding:
            return claim if (isinstance(rec, _VerifiedLegacyRecord)
                             and binding['script_sha256'] == LEGACY_RUNNER_SHA256) else None
        helpers = binding.get('helpers')
        expected = {os.path.join(os.path.dirname(binding['script']), name)
                    for name in ('native_fail_fast.py', 'process_scope.py')}
        if (not isinstance(helpers, dict) or set(helpers) != expected
                or any(not isinstance(value, str) or not re.fullmatch(r'[0-9a-f]{64}', value)
                       for value in helpers.values())):
            return None
        return claim
    if claim.get('version') == 2:
        valid = (claim.get('kind') == 'android-managed' and claim.get('scope') == 'workspace'
                 and claim.get('device') == 'android-managed-global' and paths == [root]
                 and all(re.fullmatch(r'[0-9a-f]{64}', str(claim.get(k, '')))
                         for k in ('argv_sha256', 'config_sha256')))
        return claim if valid else None
    if claim.get('version') != 1 or not re.fullmatch(
            r'[0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12}', str(claim.get('device', ''))):
        return None
    if not isinstance(paths, list) or len(paths) != 2:
        return None
    for p in paths:
        if (not isinstance(p, str) or not os.path.isabs(p) or os.path.normpath(p) != p
                or p == root or os.path.commonpath([root, p]) != root):
            return None
    return claim


def units(rec):
    claim = ui_claim(rec)
    if claim:
        native = claim['native'] if claim['version'] == 3 else claim
        return _units(build=1, android=1) if native['version'] == 2 else _units(ui=1)
    if rec.get('resource') == 'build':
        # `pool` is stamped by the producer (test_resources.pool_for). A record without one predates
        # the split; reading it as a compile is the conservative side (the narrower pool).
        return _units(test=1) if rec.get('pool') == 'test' else _units(build=1)
    if rec.get('resource') == 'device':
        # `pool` names the platform the command proves (test_resources.pool_for); without one it may
        # boot either, so it takes both device pools.
        if rec.get('pool') == 'ios':
            return _units(build=1, ui=CAPACITY['ui'])
        if rec.get('pool') == 'android':
            return _units(build=1, android=1)
        # Every simulator/emulator, plus the ONE build lane its own compile needs — the footprint
        # a claimed managed-device run already takes. Not the second build lane: an opaque device
        # run never uses it, and holding it serialized every build on the host behind one UI
        # suite (2026-11-05: one claim-less iOS uitest idled 4 build waiters incl. a kit PR gate).
        return _units(build=1, ui=CAPACITY['ui'], android=1)
    # Legacy work may hide a device/build, so it cannot overlap a newly classified UI run.
    return _units(build=1, ui=2, android=1)


def _norm(p):
    # Compare conservatively across macOS case/Unicode aliases, even on case-sensitive volumes.
    # Keep claim and execution paths unchanged. Normalize before AND after casefolding.
    return unicodedata.normalize('NFD', unicodedata.normalize('NFD', p).casefold())


def _overlap(a, b):
    a, b = _norm(a), _norm(b)
    return os.path.commonpath([a, b]) in (a, b)


def _within(path, root):
    return os.path.commonpath([_norm(path), _norm(root)]) == _norm(root)


def workspace_conflict(a, b):
    # Build and UI have distinct quotas, but not necessarily distinct writable workspaces.
    ac, bc = ui_claim(a), ui_claim(b)
    if not (ac or bc):
        return False
    ar = (ac or {}).get('workspace') or a.get('workspace')
    br = (bc or {}).get('workspace') or b.get('workspace')
    if not ar or not br or not os.path.isabs(ar) or not os.path.isabs(br):
        return True
    if ac and bc:
        return _overlap(ar, br)
    # A build beside a UI claim conflicts only when it runs IN the claimed tree or under it — the
    # only place it could write what the UI run reads. A build in an ANCESTOR tree touches none of
    # the claim's paths, and every fleet worktree sits under the kit root, so the symmetric rule
    # refused every kit-root build for the whole of any UI run (DOCK-561: ~1 h per 8 h shift).
    build, claimed = (br, ar) if ac else (ar, br)
    return _within(build, claimed)


def competes(a, b):
    au, bu = units(a), units(b)
    return any(au[k] and bu[k] for k in CAPACITY) or workspace_conflict(a, b)


def _arrived(rec):
    # A holder's `ts` is its ADMISSION time; `arrived` (carried from its waiter record) is when it
    # queued. Absent or malformed, fall back to `ts`: the conservative reading, never a TypeError
    # inside the admit lock (which would defer every managed request for the holder's lifetime).
    for key in ('arrived', 'ts'):
        if isinstance(rec.get(key), (int, float)):
            return rec[key]
    return 0


def _backfill(holders, ahead, request, cap):
    """Admit ONE build into an idle build lane while every older competitor is blocked — by the
    current holders, or FIFO-stuck behind one that is (DOCK-548) — a UI occupancy (the original
    case) OR an exclusive waiter at the head that
    cannot start until a long build releases (DK-68.4-FORGE, 2026-11-02: DK-61.6's 20-minute
    `validate` held one build unit; a `device` waiter sat at the head; a 1-unit `install` idled
    behind it for 10 minutes with the other build unit free).

    THE HEAD'S EXTRA WAIT IS BOUNDED: backfill is admitted only while the head CANNOT start under
    the current holders, so once the holders drain enough for the head, ordinary FIFO resumes and
    the head waits at most for the already-backfilled run to finish — never for a new one.
    Unknown/legacy holders (no `resource`) and an operator slot ceiling below the unit sum keep
    the conservative policy: no backfill at all.
    """
    if request.get('resource') != 'build' or cap < sum(CAPACITY.values()):
        return False
    if not holders or any(not r.get('resource') and not ui_claim(r) for _, r in holders):
        return False
    plain = [r for _, r in holders if units(r)['build'] and not ui_claim(r)]
    if any(ui_claim(r) for _, r in holders):
        # UI occupancy: ONE backfill lane, as before — a plain build already beside the UI run is
        # that lane, whatever its age.
        if plain:
            return False
    else:
        # Exclusive head blocked by plain builds: a plain build that ARRIVED after the head is a
        # prior backfill still running; one is the bound. Older ones are the original holders the
        # head queued behind — a backfill beside them is the first. A holder's `ts` is its ADMISSION
        # (rewritten when it left waiters/), so compare `arrived`: a holder that queued before the
        # head and was admitted after it arrived is not a backfill (DOCK-545: that misread idled a
        # free build unit behind 12 build waiters for up to 40 minutes). A record without `arrived` (one
        # written before this field) keeps the conservative admit-time reading.
        head_ts = min((_order_key(t, r)[0] for t, r in ahead), default=None)
        if head_ts is not None and any(_arrived(r) > head_ts for r in plain):
            return False
    used = {k: sum(units(r)[k] for _, r in holders) for k in CAPACITY}

    def blocked(r):
        if r.get('resource') in (None, 'device') or ui_claim(r):
            return any(used[k] + units(r)[k] > CAPACITY[k] for k in CAPACITY)
        root = r.get('workspace')
        return (r.get('resource') == 'build' and isinstance(root, str)
                and os.path.isabs(root) and os.path.normpath(root) == root
                and any(ui_claim(h) and workspace_conflict(r, h) for _, h in holders))
    # DOCK-548: a competitor that fits the holders but is FIFO-blocked behind one that cannot
    # start is stuck too (its only way past FIFO is this backfill, which it is not a build
    # request for); a build ahead in that position IS this backfill, so a younger build waits.
    stuck = []
    for _, r in sorted(ahead, key=lambda w: _order_key(*w)):
        if not blocked(r) and not (r.get('resource') != 'build' and any(competes(b, r) for b in stuck)):
            return False
        stuck.append(r)
    return True


def may_admit(holders, waiters, me, cap, overloaded):
    holders = [(t, r if isinstance(r, dict) else {}) for t, r in holders]
    waiters = [(t, r if isinstance(r, dict) else {}) for t, r in waiters]
    request = next((r for t, r in waiters if _order_key(t, r) == me), {})
    ahead = [w for w in waiters if _order_key(*w) < me and
             (cap < sum(CAPACITY.values()) or competes(request, w[1]))]
    if ahead and not _backfill(holders, ahead, request, cap):
        return False, f'behind {len(ahead)} competing waiter(s) (FIFO)'
    # Preserve legacy forward progress and optional valve behavior when this is truly alone.
    if not holders:
        return True, 'queue empty'
    used = {k: sum(units(r)[k] for _, r in holders) for k in CAPACITY}
    need = units(request)
    if request.get('resource') or any(r.get('resource') for _, r in holders):
        for k in CAPACITY:
            if used[k] + need[k] > CAPACITY[k]:
                return False, f'{used[k]}/{CAPACITY[k]} {k} units held; requesting {need[k]}'
    claim = ui_claim(request)
    for _, holder in holders:
        other = ui_claim(holder)
        if claim and other:
            if claim['device'] == other['device']:
                return False, 'simulator is already reserved'
            if any(_overlap(p, q) for p in claim['paths'] for q in other['paths']):
                return False, 'UI artifact directory is already reserved'
        elif (claim or other) and workspace_conflict(request, holder):
            return False, 'UI workspace overlaps another reservation'
    if len(holders) >= cap:
        return False, f'{len(holders)}/{cap} slots held, {len(waiters)} waiting'
    if overloaded():
        return False, 'host load over TESTQ_LOAD_RATIO'
    return True, f'admitted ({len(holders) + 1}/{cap} slots)'
