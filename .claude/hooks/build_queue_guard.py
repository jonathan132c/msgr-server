#!/usr/bin/env python3
"""Kit-only agent admission rail. Never rewrite or auto-approve a tool call.

Opaque programs require a device reservation; proven direct builds may use a build unit.
That conservative reservation covers scripts whose native children cannot be inferred from argv.
The operator passes through; this is a tool boundary, not an operating-system sandbox.
"""
import _imp
import hashlib
import importlib.util
import json
import marshal
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path

GOVERNED = {'Bash'}
# One metadata read covers the engine and hooks. Leave room for normal host contention;
# readiness retains a separate outer deadline. Never cache or skip authentication.
PROVENANCE_GIT_TIMEOUT = 20

READERS = {'cat', 'head', 'tail', 'wc', 'ls', 'pwd', 'echo', 'date', 'uname',
           'stat', 'ps', 'rg', 'grep', 'jq', 'true', 'false', 'test', '[', 'mkdir', 'touch',
           'cp', 'mv', 'rm', 'chmod'}
# Search flags that execute or write: rg's preprocessor and hostname helpers; and ugrep's, since
# Claude Code's shell shadows `grep` with an embedded ugrep (filter/pager/view run a program,
# config files can set them, -Q opens an editor-spawning TUI). Prefixes catch abbreviations.
SEARCH_REFUSED = {'rg': ('--pre', '--hostname-bin'),
                  'grep': ('--filter', '--pager', '--view', '--config', '--save-config',
                           '--query', '---')}
SEARCH_HINT = 'search with one direct rg or grep call (-m/-c/-l, no pipe; quote globs and regexes)'
MUTATORS = {'mkdir', 'touch', 'cp', 'mv', 'rm', 'chmod'}
CONTROLS = {'status', 'identity', 'owned', 'gate-env'}
ENGINE = '.claude/skills/run-ticket-lane/engine'
WRAPPER = '.claude/hooks/test_lifecycle.py'
LIB = '.claude/workflows/lib'
FLEET = '.claude/skills/check-fleet-drift'
# Explicit controller relays used by the delivery workflows. The entry-point manifest alone
# is not execution authority: ai_run.py, for example, executes an arbitrary argv. The loop's
# own actions the workflows relay to a subagent (drain, conflict resolution, the pre-gate base
# sync, the cross-repo filing, the Jira snapshot/mirror/dispute) execute no target repo's code
# and no argv they were handed.
CONTROLLERS = {
    'acceptance_brief.py', 'assert_workflow_agents.py', 'attribution.py', 'autofix.py', 'base_sync.py',
    'bundle_store.py', 'checkout.py', 'claims_check.py', 'classify.py', 'contract_gate.py',
    'crossrepo.py', 'design_authority.py', 'design_ref.py', 'design_review.py', 'dispatch_begin.py',
    'dispatch_scope.py', 'dispute.py', 'doc_design.py', 'drain.py', 'flake_ci.py',
    'flaky_gate.py', 'footprint.py', 'forensic.py', 'gate_advisory.py', 'gate_baseline.py',
    'gate_coverage.py', 'gate_repair.py', 'jira_mirror.py', 'jira_snapshot.py', 'jira_transitions.py',
    'journal.py', 'lane_config_workflow_agents.py',
    'lane_lease.py', 'ledger.py', 'merge.py', 'plan_review.py', 'plan_store.py', 'preflight.py', 'prove_step.py',
    'prreview.py', 'relay_write.py', 'replan_guard.py', 'request_reviews.py', 'review_threads.py',
    'resolve_conflicts.py', 'round_close.py', 'sequencer.py', 'setup_units.py', 'ship.py', 'spec_feedback.py',
    'spec_quality.py', 'source_readiness.py', 'stop.py', 'surface_gate.py', 'test_guard.py', 'verify_feature.py',
    'workflow_agents.py', 'worktree_guard.py', 'worktree_inspect.py',
}
# Workflow relays outside the lane engine, by kit-relative path, mapped to the directories their
# imports (and the kit engine subprocesses they spawn) load from: /audit-ecosystem's survey engine
# (loads the lane engine's clock.py; shallow-clones with git and queries gh, never runs a line of
# what it cloned — ADR 0014); /design-compare's two engines for their pure subcommands (the
# capture itself boots a simulator and Appium, a device-class run under ADR 0056, so REFUSED_TOKENS
# sends it through the lifecycle wrapper); and the /resolve-flags, /create-jira-batches and
# /intake-jira-tickets relays of the convert-doc-to-jira engine (normalize/validate append the lane
# engine to sys.path; apply_overrides --guarded spawns its content_guard.py; the verify trio reads
# Jira; intake_transaction re-spawns ITSELF by its own resolved path). None executes a target repo's
# code. Scaffold metadata probes are SCAFFOLD_CONTROLLERS below.
KIT_CONTROLLERS = {
    '.claude/workflows/lib/ecosystem.py': (LIB, ENGINE),
    '.claude/skills/design-capture/engine/design_capture.py': (
        '.claude/skills/design-capture/engine', ENGINE),
    '.claude/skills/design-compare/engine/design_compare.py': (
        '.claude/skills/design-compare/engine',),
    **{f'.claude/skills/convert-doc-to-jira/engine/{name}.py': (
        '.claude/skills/convert-doc-to-jira/engine', ENGINE)
       for name in ('normalize', 'validate', 'apply_overrides', 'preview', 'capture_fields',
                    'verify_fields', 'verify_links', 'intake_transaction')},
}
# Kit shell scripts a workflow relays as `bash <exact kit path> …`: pristine over the directories
# they live in and source from (their own bytes are tracked blobs in those directories, so an
# edit revokes them). Each runs only kit python by fixed path and the kit's env file; neither
# takes a command to execute. Not a general bash admission — a path outside this table is refused.
SHELL_CONTROLLERS = {
    '.claude/skills/convert-doc-to-jira/engine/intake_prepare.sh': (
        '.claude/skills/convert-doc-to-jira/engine', ENGINE),
    '.claude/skills/run-ticket-lane/engine/jira_rest_snapshot.sh': (ENGINE,),
}
# Tokens that turn an admitted kit script into something the guard refuses: a subcommand that
# reserves the device (run it inside `test_lifecycle.py run ... --resource device -- ...`).
# Matched on any bare token, so an option value spelled the same is refused too — conservative,
# like a quoted mention.
REFUSED_TOKENS = {
    '.claude/skills/design-capture/engine/design_capture.py': {'capture'},
}
# Scaffold metadata probes do not launch native builds. Authenticate their complete import trees:
# workflows/lib, the fleet-drift manifest library and the hooks for all of them, plus what each one
# also loads (gate_plan_gen imports the lane engine's gate_plan; check_all spawns every check-*
# validator, and the fleet-drift and engine-contract validators load workflows/lib). `--root
# <target>` is admitted: they read a target repo's files and execute none of its code. The
# executable readiness verifier still requires an owned device reservation.
SCAFFOLD_CONTROLLERS = {
    '.claude/workflows/lib/inventory.py': ({None}, ()),
    '.claude/workflows/lib/recover.py': ({None}, ()),
    '.claude/workflows/lib/gate_plan_gen.py': ({'derive', 'write', 'ci', 'region'}, (ENGINE,)),
    '.claude/skills/check-all/check_all.py': ({None}, ('.claude/skills',)),
    '.claude/workflows/lib/scaffold_verify.py': ({'prepare', 'review', 'status'}, ()),
    '.claude/skills/check-fleet-drift/scaffold_manifest.py': (
        {'verify-update', 'write', 'prepare-update', 'write-update', 'abort-update'}, ()),
}
# Each refusal names its own cause (a bare "must use test_lifecycle.py" sent MSGR-2.12-IOS agents to
# wrapper paths that do not exist). no() returns False exactly where `return False` stood; a rule that
# merely does not apply records nothing. main() prints the first reason.
REASONS = []
PRISTINE_FAILURE = None   # the first reason the last pristine() check failed


def no(reason):
    REASONS.append(reason)
    return False


def reject_provenance(reason):
    print(f'build-queue-guard: provenance: {reason}', file=sys.stderr)
    return False


def root_dir():
    for parent in Path(__file__).resolve().parents:
        if (parent / '.claude/settings.json').is_file() and (parent / 'AGENTS.md').is_file():
            return parent
    raise ValueError('cannot locate the hook project')


def pristine(root, paths):
    """Only committed, unchanged execution infrastructure is trusted unwrapped.

    Check the whole controller directory, including untracked Python modules that could shadow
    imports. One stray or edited file silently revokes EVERY controller for every subagent, so
    the first offender is named (PRISTINE_FAILURE and the provenance line): a refusal that does
    not say which file is a stall nobody can diagnose from the journal.
    """
    global PRISTINE_FAILURE
    PRISTINE_FAILURE = _pristine_failure(root, paths)
    return PRISTINE_FAILURE is None or reject_provenance(PRISTINE_FAILURE)


def _pristine_failure(root, paths):
    """None when `paths` are pristine, else one line naming the first offender."""
    tracked = subprocess.run(['git', '-C', str(root), 'ls-tree', '-rz', 'HEAD', '--', *paths],
                             capture_output=True, timeout=PROVENANCE_GIT_TIMEOUT, check=False)
    if tracked.returncode or not tracked.stdout:
        return f'Git metadata unavailable: git ls-tree could not list {", ".join(paths)}'
    expected = set()
    for entry in tracked.stdout.split(b'\0'):
        if not entry:
            continue
        meta, name = entry.split(b'\t', 1)
        mode, kind, digest = meta.split()
        rel = os.fsdecode(name)
        if kind != b'blob' or mode == b'120000':
            return f'{rel} is tracked as a symlink or non-blob'
        if rel == '.claude/hooks/build-queue-guard.sh':
            continue
        expected.add(rel)
        try:
            data = (root / rel).read_bytes()
        except OSError:
            return f'{rel} is tracked but missing or unreadable'
        raw = b'blob ' + str(len(data)).encode() + b'\0' + data
        actual = hashlib.sha256(raw) if len(digest) == 64 else hashlib.sha1(raw)
        if actual.hexdigest() != digest.decode():
            if rel == '.claude/hooks/build_queue_guard.py':
                # The guard itself may be under review (source-only), but its cache is then
                # never trusted: a .pyc authenticates only against the committed guard source.
                expected.remove(rel)
                continue
            return f'committed bytes changed: {rel} differs from HEAD (uncommitted edit)'
    # Index flags cannot hide content changes; ignored Python modules cannot shadow imports.
    for prefix in paths:
        target = root / prefix
        if not target.is_dir() and prefix not in expected:
            return f'{prefix} is absent'
        if target.is_dir():
            for path in target.rglob('*'):
                rel = path.relative_to(root).as_posix()
                if path.is_symlink():
                    return f'{rel} is a symlink'
                if not path.is_file():
                    continue
                if rel in {'.claude/hooks/build_queue_guard.py', '.claude/hooks/build-queue-guard.sh'}:
                    continue
                if '__pycache__' in path.parts and path.suffix == '.pyc':
                    if not valid_cache(root, path, expected):
                        return f'{rel} is a bytecode cache that does not match its committed source'
                elif (path.suffix in {'.py', '.pyc', '.so', '.pyd', '.dll', '.dylib'}
                      and rel not in expected):
                    return f'{rel} is untracked (not in HEAD)'
    return None


def pristine_report(root):
    """`--pristine`: every directory an admitted relay loads from, and the first offender in each.
    Exit 0 when all are pristine. For operators and the doctor; never consulted by the hook."""
    dirs = [ENGINE, *infrastructure(root), LIB, FLEET]
    for extra in (*KIT_CONTROLLERS.values(), *SHELL_CONTROLLERS.values(),
                  *(more for _verbs, more in SCAFFOLD_CONTROLLERS.values())):
        dirs.extend(d for d in extra if d not in dirs)
    bad = {d: _pristine_failure(root, [d]) for d in dirs}
    bad = {d: why for d, why in bad.items() if why}
    for d, why in bad.items():
        print(f'NOT PRISTINE {d}: {why}')
    if not bad:
        print(f'pristine: {len(dirs)} relay director{"y" if len(dirs) == 1 else "ies"} match HEAD')
    return 1 if bad else 0


def valid_cache(root, path, expected):
    """Tagged caches are only trusted when their code matches the authenticated source.

    Other interpreter tags and caches without source cannot be imported by this interpreter's
    normal finder. A sourceless .pyc outside __pycache__ is refused by pristine().
    """
    data = path.read_bytes()
    if data[:4] != importlib.util.MAGIC_NUMBER:
        return True
    source = path.parent.parent / (path.name.split('.', 1)[0] + '.py')
    if not source.exists():
        return True
    if source.relative_to(root).as_posix() not in expected:
        return False
    # Match the importer's invalidation rules before examining executable cache code. A pull
    # normally leaves stale caches; Python ignores these and recompiles authenticated source.
    if len(data) < 16:
        return True
    flags = int.from_bytes(data[4:8], 'little')
    if flags & ~3:
        return True
    if flags & 1:
        policy = getattr(_imp, 'check_hash_based_pycs', 'never')
        if (policy != 'never' and (flags & 2 or policy == 'always')
                and data[8:16] != importlib.util.source_hash(source.read_bytes())):
            return True
    else:
        stat = source.stat()
        if (int.from_bytes(data[8:12], 'little') != int(stat.st_mtime) & 0xffffffff
                or int.from_bytes(data[12:16], 'little') != stat.st_size & 0xffffffff):
            return True
    code = marshal.loads(data[16:])
    opt = re.search(r'\.opt-([12])\.pyc$', path.name)
    return code == compile(source.read_bytes(), code.co_filename, 'exec',
                           dont_inherit=True, optimize=int(opt[1]) if opt else 0)


def executable(word, name):
    found = shutil.which(name)
    return bool(found) and (word == name or Path(word).resolve() == Path(found).resolve())


def direct_git_add(argv):
    """Recognize a direct staging child, never inspect opaque scripts or aliases.

    Unknown globals keep the existing device reservation. This is routing policy,
    not authority to run arbitrary Git without admission.
    """
    if not argv or Path(argv[0]).name != 'git':
        return False
    options = {'-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'}
    flags = {'--no-pager', '--paginate', '--bare', '--no-replace-objects',
             '--literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs'}
    index = 1
    while index < len(argv):
        word = argv[index]
        if word in options:
            index += 2
        elif word in flags or any(word.startswith(opt + '=') for opt in options if opt.startswith('--')):
            index += 1
        elif word.startswith(('-C', '-c')) and len(word) > 2:
            index += 1
        else:
            return word == 'add'
    return False


def lifecycle(root, argv, cwd):
    if len(argv) < 3 or not executable(argv[0], 'python3'):
        return False
    script = (cwd / argv[1]).resolve()
    if script != root / WRAPPER:
        return (no(f'{argv[1]} is not the wrapper; it is {root / WRAPPER} (run it from the kit root or by that absolute path)')
                if Path(argv[1]).name == 'test_lifecycle.py' else False)
    dependencies = infrastructure(root)
    if not pristine(root, dependencies):
        return no('the kit hooks failed provenance (see the provenance line); report it')
    if argv[2] in CONTROLS:
        return True
    if argv[2] != 'run' or '--' not in argv:
        return no(f'the wrapper takes: python3 {WRAPPER} run OPTIONS -- COMMAND')
    split = argv.index('--')
    if direct_git_add(argv[split + 1:]):
        return no('the workflow owns staging: return implementation edits to the lane for its canonical '
                  'worktree_guard.py --snapshot step; do not reserve build units for git add')
    sys.path.insert(0, str(root / '.claude/hooks'))
    from test_resources import untargeted_run
    untargeted = untargeted_run(argv[split + 1:])
    if untargeted:
        return no(f'{untargeted}. A subagent runs TARGETED checks only: the lane runs the whole gate and '
                  'the full UI suite itself, phase by phase, after you return. Run the specific check '
                  'instead, e.g. `swift test --filter <Suite>`, `make gate-checks`, '
                  '`python3 scripts/ci/ui-tests.py --mode focused -- ...`, `xcodebuild test-without-building '
                  '... -only-testing:<Target>/<Class>`, or a Gradle device task with '
                  '`-Pandroid.testInstrumentationRunnerArguments.class=<Class>`')
    opts = argv[3:split]
    allowed = {'--workspace', '--cwd', '--mode', '--phase', '--timeout', '--resource', '--result'}
    switches = {'--admission', '--drain-children'}
    values = {}
    usage = ('wrapper options: --workspace W --cwd C --mode read|mutate|orchestrate --phase NAME '
             '--timeout SECONDS --resource device|build [--result PATH] -- COMMAND, each once')
    while opts:
        key = opts.pop(0)
        if key in switches:
            continue
        if key not in allowed or key in values or not opts:
            return no(usage)
        values[key] = opts.pop(0)
    timeout = quietly(float, values.get('--timeout', '0'))  # not a number: no match, refused below
    resource = values.get('--resource')
    if resource == 'build':
        sys.path.insert(0, str(root / '.claude/hooks'))
        from test_resources import direct_build
        if not direct_build(argv[split + 1:], cwd=cwd / values.get('--cwd', ''),
                            workspace=cwd / values.get('--workspace', ''), root=root):
            return no('--resource build admits only a provable direct build; use --resource device')
    return (resource in {'device', 'build'} and values.get('--mode') in {'read', 'mutate', 'orchestrate'}
            and timeout > 0
            and timeout < float('inf')
            and all(values.get(key) for key in ('--workspace', '--cwd', '--phase'))
            and bool(argv[split + 1:])) or no(usage)


def infrastructure(root):
    # Authenticate every possible sibling import, including modules ignored by git. The rail
    # itself is not an execution dependency and may be under review before its first commit.
    paths = ['.claude/hooks']
    if (root / '.claude/host-test-contract.json').exists():
        paths.append('.claude/host-test-contract.json')
    return paths


def provenance_refusal(rel):
    engine = f' — engine not pristine — {PRISTINE_FAILURE}: commit or remove it, every engine relay ' \
             'is refused until then' if PRISTINE_FAILURE else ''
    return no(f'{rel} runs directly, but its entry-point or provenance check failed{engine}; '
              'report it rather than wrapping it')


def scaffold_controller(root, argv, cwd):
    if len(argv) < 2 or not executable(argv[0], 'python3'):
        return False
    script = (cwd / argv[1]).resolve()
    rel = script.relative_to(root).as_posix()
    entry = SCAFFOLD_CONTROLLERS.get(rel)
    if entry is None:
        return False
    verbs, extra = entry
    if None not in verbs and (len(argv) < 3 or argv[2] not in verbs):
        return no(f'{rel} admits only the verbs {", ".join(sorted(verbs))}')
    dependencies = [LIB, FLEET, *extra, *infrastructure(root)]
    return (script.is_file() and pristine(root, dependencies)) or provenance_refusal(rel)


def shell_controller(root, argv, cwd):
    if len(argv) < 2 or not executable(argv[0], 'bash'):
        return False
    script = (cwd / argv[1]).resolve()
    rel = script.relative_to(root).as_posix()
    if rel not in SHELL_CONTROLLERS:
        return False
    return (script.is_file() and pristine(root, [*SHELL_CONTROLLERS[rel], *infrastructure(root)])
            ) or provenance_refusal(rel)


def quietly(check, *args):
    """A path outside the kit, or one Path cannot parse, is no match; the caller still refuses."""
    try:
        return check(*args)
    except ValueError:  # OSError still reaches main(): 'infrastructure unavailable'
        return False


def controller(root, argv, cwd):
    if len(argv) < 2 or not executable(argv[0], 'python3'):
        return False
    script = (cwd / argv[1]).resolve()
    rel = script.relative_to(root).as_posix()
    if rel in KIT_CONTROLLERS:
        # A refused flag in every spelling argparse accepts: bare, `--flag=value`, and any
        # unambiguous abbreviation (`--roo`, `--r`) — the parser's own leniency must not be a door.
        refused = REFUSED_TOKENS.get(rel, ())
        if any(t == tok or t.startswith(tok + '=') or (tok.startswith('--') and len(t) > 2
                                                        and tok.startswith(t.split('=', 1)[0]))
               for t in argv[2:] for tok in refused):
            return no(f'{rel} {"/".join(sorted(refused))} reserves the device: run it through the wrapper')
        return (script.is_file() and pristine(root, [*KIT_CONTROLLERS[rel], *infrastructure(root)])
                ) or provenance_refusal(rel)
    if script.name in CONTROLLERS and script.parent != root / ENGINE:
        return no(f'{argv[1]} resolved to {script}: engine controllers run from the kit root, as '
                  f'python3 {root / ENGINE / script.name}, never wrapped')
    if script.name not in CONTROLLERS:
        return False
    manifest = json.loads((root / '.claude/engine-contract.json').read_text())
    return (rel in manifest['entryPoints'] and script.is_file()
            and pristine(root, [ENGINE, *infrastructure(root)])) or provenance_refusal(script.name)


def touches_hooks(root, argv, cwd):
    """Bare filesystem helpers cannot modify their own installed admission runtime.

    Check lexical and resolved paths: both a hook symlink and an alias into the runtime
    need protection. Parents matter too (rm -rf .claude). Conservatively treat every
    operand as a possible destination, including --target-directory=PATH.
    """
    protected = [root / '.claude/hooks', root / '.codex/hooks']
    for word in argv[1:]:
        if word.startswith('-') and '=' not in word:
            continue
        value = word.split('=', 1)[1] if word.startswith('-') else word
        path = cwd / value
        for candidate in (Path(os.path.abspath(path)), path.resolve()):
            if any(candidate == p or p in candidate.parents or candidate in p.parents
                   for p in protected):
                return True
    return False


# READ-ONLY GIT runs directly, with no test-queue reservation (DK-69.4-FORGE, 2026-11-02: four
# conflict-resolution agents each queued `git status` through the lifecycle as a `device` run —
# every unit of the pool — for minutes behind lane gates; a ten-call merge would have held the
# device queue ten times over). A CLOSED set of subcommands that only read the repository, with
# every option that could run a program, write a file or change config refused by name, and
# `-C <dir>` confined to the kit root. Anything else `git` stays on the wrapper path.
GIT_READ_SUBCOMMANDS = {'status', 'log', 'diff', 'show', 'ls-tree', 'ls-files', 'rev-parse', 'rev-list',
                        'merge-base', 'grep', 'blame', 'describe', 'name-rev', 'cat-file', 'remote'}
GIT_READ_LISTINGS = {'stash': {'list', 'show'}, 'worktree': {'list'}, 'tag': {'-l', '--list'},
                     'branch': {'--list', '-a', '-r', '--show-current', '-v', '-vv', '--contains'}}
GIT_REFUSED_OPTIONS = ('--ext-diff', '--textconv', '--output', '-O', '--open-files-in-pager', '--exec',
                       '-c', '--config', '--config-env', '--git-dir', '--work-tree', '--namespace',
                       '--exec-path', '--super-prefix', '-p', '--paginate', '--no-optional-locks')


def readonly_git(root, argv, cwd):
    """True only for a direct `git` invocation this guard can prove reads the repository."""
    toks = list(argv[1:])
    where = cwd
    while toks and toks[0] == '-C':
        if len(toks) < 2:
            return False
        where = Path(toks[1]) if os.path.isabs(toks[1]) else (where / toks[1])
        toks = toks[2:]
    if not toks or any(t.startswith('-') for t in [toks[0]]):
        return False  # a global option before the subcommand (`git -c …`, `git -p …`) is refused
    try:
        where = where.resolve()
        if not (where == root or root in where.parents):
            return False  # confined to the kit root (the worktrees live under it)
    except OSError:
        return False
    sub, rest = toks[0], toks[1:]
    for t in rest:
        if t == '--':
            break
        if t.startswith('-') and any(t == o or t.startswith(o + '=') for o in GIT_REFUSED_OPTIONS):
            return False
        if t.startswith('-O') and sub == 'grep':
            return False
    if sub in GIT_READ_SUBCOMMANDS:
        if sub == 'remote' and rest and rest[0] not in ('-v', '--verbose', 'show', 'get-url'):
            return False
        return True
    allowed = GIT_READ_LISTINGS.get(sub)
    if allowed is None:
        return False
    if sub in ('stash', 'worktree'):
        return bool(rest) and rest[0] in allowed
    # tag/branch: a listing flag must be present and no bare name may create or move anything
    flags = [t for t in rest if t.startswith('-')]
    return bool(flags) and all(t in allowed or t.startswith('--list') for t in flags) and (
        any(t in ('-l', '--list', '--show-current') or t.startswith('--list') for t in flags)
        or sub == 'branch' and set(flags) & {'-a', '-r', '-v', '-vv', '--contains'})


def permitted(root, argv, cwd):
    if lifecycle(root, argv, cwd):
        return True
    if Path(argv[0]).name == 'git' and executable(argv[0], 'git') and readonly_git(root, argv, cwd):
        return True
    try:
        if controller(root, argv, cwd) or scaffold_controller(root, argv, cwd) or shell_controller(root, argv, cwd):
            return True
    except ValueError:
        if len(argv) > 1 and Path(argv[1]).name in CONTROLLERS:
            no(f'{argv[1]} resolved outside the kit: engine controllers run from the kit root, as '
               f'python3 {root / ENGINE / Path(argv[1]).name}, never wrapped')
    name = Path(argv[0]).name
    if name == 'git' and executable(argv[0], 'git'):
        sub = next((t for t in argv[1:] if not t.startswith('-')), '(none)')
        return no(f'`git {sub}` is not an admitted direct command: only READ-ONLY git runs directly '
                  f'(status, log, diff, show, ls-tree, ls-files, rev-parse, rev-list, merge-base, grep, '
                  f'blame, stash list, worktree list, branch --list; no -c/-p/--ext-diff/--output; -C '
                  f'confined to the kit root) — read files with the Read tool, inspect a ticket worktree '
                  f'with python3 {root / ENGINE}/worktree_inspect.py INSTANCE KEY, or run it through the wrapper')
    if name not in READERS or not (argv[0] == name or executable(argv[0], name)):
        python3 = quietly(executable, argv[0], 'python3')
        if name.startswith('python') and not python3:
            return no('run a script as python3 SCRIPT (exactly python3, not python or an interpreter path)')
        if python3:
            script = argv[1] if len(argv) > 1 else 'python3 with no script'
            return no(f'{script} is neither the kit wrapper nor an admitted controller: run it through the wrapper')
        return no(f'`{name}` is not an admitted direct command: read files with the Read tool, {SEARCH_HINT}, '
                  f'inspect a ticket worktree with python3 {root / ENGINE}/worktree_inspect.py '
                  'INSTANCE KEY, or run it through the wrapper')
    for arg in argv[1:]:
        flag = arg.split('=', 1)[0]
        if any(arg.startswith(bad) or (flag.startswith('--') and len(flag) > 2
                                       and bad.startswith(flag))
               for bad in SEARCH_REFUSED.get(name, ())):
            return no(f'{name} {flag} runs a program or writes a file: {SEARCH_HINT}')
        if name == 'grep' and re.match(r'-[^-]*Q', arg):
            return no(f'grep -Q opens an interactive query UI: {SEARCH_HINT}')
        # test/[ evaluate operands arithmetically (bash 4.3+ `-v 'a[$(cmd)]'`, zsh -eq): a
        # single-quoted `$` the shell left alone would be substituted by the builtin itself.
        if name in {'test', '['} and ('$' in arg or '`' in arg):
            return no(f'{name} would evaluate the $ in {arg!r}: write the literal value')
    if name in MUTATORS and touches_hooks(root, argv, cwd):
        return no('agents cannot mutate installed hooks; report hook failures for operator repair')
    return True


def shell_evaluated(command):
    """The first thing the shell would evaluate, or None. `$` and backticks are literal only inside
    single quotes (escaped or double-quoted they stay refused); globs, braces and tilde only quoted."""
    quote = None
    escaped = False
    for index, char in enumerate(command):
        if char in '$`' and quote != "'":
            return ('shell expansion ($VAR, $(...) or backticks) is opaque: \'$\' and backticks are '
                    'admitted only inside SINGLE quotes (rg \'foo$\'); unquoted, escaped or double-quoted '
                    'they are evaluated and refused')
        if escaped:
            escaped = False
        elif char == '\\' and quote != "'":
            escaped = True
        elif char in {'"', "'"}:
            if quote is None:
                quote = char
            elif quote == char:
                quote = None
        elif quote is None and (char in '*?~(){}' or (char == '[' and
                index + 1 < len(command) and not command[index + 1].isspace())):
            return 'unquoted glob, brace or tilde: single-quote the argument (rg \'a*b\') or name the files explicitly'
    return None


def decide(event):
    if not isinstance(event, dict) or 'tool_name' not in event:
        return no('unparseable hook event')
    role = event.get('agent_type')
    if role is not None and not isinstance(role, str):
        return no('malformed agent_type')
    if not role and not os.environ.get('GANTRY_CODEX_AGENT_ROLE'):
        return True
    if event['tool_name'] != 'Bash':
        return True
    if os.environ.get('TESTQ_DISABLE') == '1':
        return no('agent execution is disabled by the operator (TESTQ_DISABLE=1)')
    command = event.get('tool_input', {}).get('command')
    if not isinstance(command, str) or not command.strip():
        return no('empty command')
    # Relays append literal status labels with varying quoting. Admit only a final echo
    # whose sole expansion is $?: no substitution, redirection or extra program. Validate
    # quoting too, then apply every normal check to the preceding command.
    # Strip spaces, tabs and newlines only: a trailing \r is NOT inert (bash would run `arg\r`,
    # not the command judged here), so it must survive to the multi-line refusal below.
    command = command.strip(' \t\n')
    report = re.search(r'(?:;[ \t]*|\n[ \t]*)(echo[ \t]+[^\n;]+)$', command)
    if report:
        body = report[1]
        if (body.count('$?') == 1 and '$' not in body.replace('$?', '')
                and not shell_evaluated(body.replace('$?', '0'))
                and re.fullmatch(r"""[A-Za-z0-9_ \t:=.?'"\\$+-]+""", body)):
            shlex.split(body)
            command = command[:report.start()].rstrip()
    # Shell evaluation is opaque. Quoted argv remains supported; substitutions and expansion
    # tricks must run inside the owned command. Single quotes are literal to the outer shell, so
    # `-- bash -c '... $F'` reaches only the wrapped command; a double-quoted `$` stays refused.
    if any(c in command for c in ('\n', '\r')):
        return no('multi-line command: run each command as its own Bash call')
    evaluated = shell_evaluated(command)
    if evaluated:
        return no(evaluated)
    # A terminal stderr-to-stdout merge neither executes code nor writes a file.
    # Admit only this exact form, then authenticate every underlying command as usual.
    # Other descriptors, file redirections and pipelines remain parser refusals.
    stderr_capture = re.search(r'[ \t]+2>&1$', command)
    if stderr_capture:
        command = command[:stderr_capture.start()]
    lexer = shlex.shlex(command, posix=True, punctuation_chars=';&|<>')
    lexer.whitespace_split = True
    lexer.commenters = ''
    tokens = list(lexer)
    root = root_dir()
    cwd = Path(event.get('cwd') or root).resolve()
    changed_cwd = False
    segment = []
    segments = []
    for token in tokens:
        if re.fullmatch(r'[;&|<>]+', token):
            if token in {';', '&&'} and not segment:
                return no(f'empty command before {token}')
            if token not in {';', '&&'}:
                return no(f'shell operator {token} (pipes, ||, redirects and background jobs are refused): '
                          'run one literal command per call and read its output from the tool result')
            segments.append(segment)
            segment = []
        else:
            segment.append(token)
    # A standalone redirection after ';' or '&&' is a separate shell command. It
    # could replace the controller's exit status with zero, so never strip that form.
    if stderr_capture and not segment:
        return no('a bare 2>&1 after ; or && is refused')
    if segment:
        segments.append(segment)
    for argv in segments:
        if re.match(r'^[A-Za-z_][A-Za-z0-9_]*=', argv[0]):
            return no('a leading VAR=value assignment is refused: pass the value as an argument')
        if argv[0] == 'cd' and len(argv) == 2:
            if not Path(argv[1]).is_absolute():
                return no('cd takes one exact, existing, canonical absolute directory (no trailing slash, no .., no symlink)')
            cwd = (cwd / argv[1]).resolve()
            if not cwd.is_dir() or argv[1] != str(cwd):
                return no('cd takes one exact, existing, canonical absolute directory (no trailing slash, no .., no symlink)')
            changed_cwd = True
            continue
        if (changed_cwd and executable(argv[0], 'python3')
                and len(argv) > 1 and not Path(argv[1]).is_absolute()
                and not quietly(scaffold_controller, root, argv, cwd)):
            return no(f'relative script {argv[1]} after cd: pass its absolute path instead')
        if not permitted(root, argv, cwd):
            return False
    return bool(segments)


def guidance(root):
    return ('build-queue-guard: admitted forms, one literal command per call: engine controllers run '
            f'directly as python3 {root / ENGINE}/NAME.py ...; everything else runs as python3 '
            f'{root / WRAPPER} run --workspace W --cwd C --mode read --phase NAME --timeout SECONDS '
            '--resource device -- COMMAND (--resource build only where the queue can prove a direct build '
            'or host test); raw native builds and opaque scripts run only through that wrapper')


def main():
    if sys.argv[1:] == ['--pristine']:
        return pristine_report(root_dir())
    try:
        allowed = decide(json.load(sys.stdin))
    except subprocess.TimeoutExpired:
        reject_provenance(f'Git metadata timed out after {PROVENANCE_GIT_TIMEOUT}s')
        allowed = False
    except OSError:
        reject_provenance('infrastructure unavailable')
        allowed = False
    except Exception:  # fail CLOSED on parse, provenance, filesystem or helper doubt
        allowed = False
    if not allowed:
        try:  # diagnostics only: nothing here may change the refusal's exit code
            reason = REASONS[0] if REASONS else 'the hook event could not be read or checked'
            print(f'build-queue-guard: refused: {reason}', file=sys.stderr)
            print(guidance(quietly(root_dir) or Path('.')), file=sys.stderr)  # relative if no root
        except Exception:
            pass
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
