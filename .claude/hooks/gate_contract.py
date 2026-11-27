#!/usr/bin/env python3
"""gate_contract.py — a target repo's own CI fails when its gate pieces drift from its plan.

DK-55.5-FORGE. A scaffolded repo carries its gate three times: `.claude/gate-plan.json` (the
contract the lane's gate engine holds it to), the `/quality-gate` skill's phase table (which
documents it), and the job steps between the `# >>> gantry gate-plan phases` / `# <<< gantry
gate-plan phases` markers of `.github/workflows/claude-quality-gate.yml` (which CI runs). Nothing
on the target's side noticed when one of the three was edited alone, and the kit's fleet validator
(check-fleet-drift) only runs on a machine that has the fleet checked out. The generated CI
workflow therefore runs THIS script as its first step: it re-derives the plan from the skill and
from the workflow, compares both to the plan file, and exits 1 naming the FIRST differing step —
so a target cannot drift from its own plan without its own CI saying so.

SELF-CONTAINED ON PURPOSE. A target carries no kit engine, so the two small readers below re-state
the kit's (`gate_inventory.compile_skill`'s table rows and `gate_plan_gen.ci_steps`' region parse)
in pure stdlib. The kit pins them to agree: test/run.d/35b-gate-contract.sh runs this file against
targets rendered by the kit's own generator code. Copied byte-for-byte from
`.claude/templates/hooks/gate_contract.py`; check-hooks and check-fleet-drift hold the copy to it.

Usage: python3 .claude/hooks/gate_contract.py [--root DIR]
Exit 0 conformant (or no plan and no plan-rendered pieces: nothing to hold) · 1 the first
mismatch, named · 2 a piece exists but cannot be read.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import shlex
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from gate_profiles import ProfileError, execute, read_plan, workflow_file  # noqa: E402

PLAN_FILE = ".claude/gate-plan.json"
SKILL_FILE = ".claude/skills/quality-gate/SKILL.md"
CI_FILE = ".github/workflows/claude-quality-gate.yml"
BEGIN = "# >>> gantry gate-plan phases"
END = "# <<< gantry gate-plan phases"
KINDS = ("setup", "check", "test")


class Unreadable(Exception):
    """A gate piece exists but cannot be parsed (exit 2)."""


def load_plan(path):
    """[{name, kind, argv, cwd}] from the plan file; Unreadable names the first problem. The optional
    row keys (`resource`, `inputs`) are the engine's admission data, never part of this contract:
    the skill table and the CI region render the four keys, so the comparison projects to them."""
    try:
        return [{k: row[k] for k in ('name', 'kind', 'argv', 'cwd')} for row in read_plan(path)[1]]
    except (OSError, ValueError) as exc:
        raise Unreadable(f'{PLAN_FILE}: {exc}') from exc


def skill_rows(text):
    """[{name, kind, argv, cwd}] from the skill's `| name | kind | argv | cwd |` table, or None."""
    rows, in_table, seen = [], False, False
    for line in text.splitlines():
        head = [c.strip().lower() for c in line.strip().strip("|").split("|")]
        if line.startswith("|") and head[:3] == ["name", "kind", "argv"]:
            if seen:
                raise Unreadable(f"{SKILL_FILE}: more than one phase table")
            in_table = seen = True
            continue
        if not in_table:
            continue
        if not line.startswith("|"):
            in_table = False
            continue
        cells = [c.strip().strip("`") for c in line.strip().strip("|").split("|")]
        if cells[0].startswith("-"):
            continue
        if len(cells) < 3 or cells[1] not in KINDS:
            raise Unreadable(f"{SKILL_FILE}: malformed phase row {line.strip()!r}")
        try:
            argv = shlex.split(cells[2])
        except ValueError as e:
            raise Unreadable(f"{SKILL_FILE}: phase {cells[0]!r} argv does not parse ({e})") from e
        cwd = (cells[3] if len(cells) > 3 else "") or "."
        rows.append({"name": cells[0], "kind": cells[1], "argv": argv, "cwd": cwd})
    return rows if seen else None


def _unscalar(text):
    text = text.strip()
    if text.startswith('"'):
        try:
            return json.loads(text)
        except ValueError as e:
            raise Unreadable(f"{CI_FILE}: bad quoted value {text!r} ({e})") from e
    return text


def ci_rows(text):
    """[{name, run, cwd}] from the workflow's gate-plan phase region, or None (no region)."""
    lines = text.split("\n")
    starts = [i for i, ln in enumerate(lines) if ln.strip() == BEGIN]
    ends = [i for i, ln in enumerate(lines) if ln.strip() == END]
    if not starts and not ends:
        return None
    if len(starts) != 1 or len(ends) != 1 or ends[0] < starts[0]:
        raise Unreadable(f"{CI_FILE}: needs exactly one '{BEGIN}' ... '{END}' region")
    steps = []
    for ln in lines[starts[0] + 1:ends[0]]:
        s = ln.strip()
        if s.startswith("- name:"):
            steps.append({"name": _unscalar(s[len("- name:"):]), "run": None, "cwd": "."})
        elif steps and s.startswith("run:"):
            steps[-1]["run"] = _unscalar(s[len("run:"):])
        elif steps and s.startswith("working-directory:"):
            steps[-1]["cwd"] = _unscalar(s[len("working-directory:"):])
        elif s and not s.startswith("#"):
            raise Unreadable(f"{CI_FILE}: unexpected line in the phase region: {ln.strip()!r}")
    return steps


def phase_region_rows(body):
    """The existing Android emulator action may own one literal executor script."""
    if not any(line.strip().startswith('uses:') for line in body):
        return ci_rows(BEGIN + '\n' + '\n'.join(body) + '\n' + END)
    allowed = {'api-level', 'arch', 'disable-animations', 'script'}
    name, action, options = None, None, {}
    for line in body:
        if not line.strip() or line.lstrip().startswith('#'):
            continue
        if line.startswith('      - name:') and name is None:
            name = _unscalar(line.split(':', 1)[1])
        elif line == '        uses: reactivecircus/android-emulator-runner@v2' and action is None:
            action = True
        elif line == '        with:':
            continue
        elif line.startswith('          ') and ':' in line:
            key, value = line.strip().split(':', 1)
            if key not in allowed or key in options:
                raise Unreadable('multi-job CI: unsupported emulator action option')
            options[key] = _unscalar(value)
        else:
            raise Unreadable('multi-job CI: unsupported action phase container')
    if (not name or not action or set(options) != allowed or options['api-level'] != '35'
            or options['arch'] != 'x86_64' or options['disable-animations'] != 'true'
            or options['script'] != shlex.join(['python3', '.claude/hooks/gate_contract.py',
                                               '--run-phase', name, '--profile', 'ci'])):
        raise Unreadable('multi-job CI: emulator phase must execute its exact declared CI profile')
    return [{'name': name, 'run': options['script'], 'cwd': '.'}]


def multi_job_rows(text):
    """Read explicit per-job regions; unsupported YAML authority is refused, never guessed.

    Regions contain scalar name/run/working-directory steps only. Each owning job must be
    unconditional, without inherited run defaults, and execute this contract before any region.
    Extra project steps remain outside regions and are never removed or credited as coverage.
    """
    marker = re.compile(r"^([ \t]*)# (>>>|<<<) gantry gate-plan phases job=([a-zA-Z0-9_-]+)$")
    lines = text.splitlines()
    if not any(marker.fullmatch(line) for line in lines):
        return None
    for key in ('on', 'jobs'):
        pattern = rf'''(?m)^(?:{key}|'{key}'|"{key}")\s*:'''
        if len(re.findall(pattern, text)) != 1:
            raise Unreadable('multi-job CI: duplicate or missing workflow authority mapping')
    if any('\t' in line[:len(line) - len(line.lstrip())] for line in lines):
        raise Unreadable('multi-job CI: tabs in indentation are unsupported')
    header = re.search(r"(?m)^(?:on|'on'|\"on\"):\s*\n((?:[ \t].*\n|\n)*)", text)
    if not header or not re.search(r'(?m)^  pull_request:(?: \{\})?\s*$', header[1]):
        raise Unreadable('multi-job CI: an automatic pull_request trigger is required')
    trigger = re.search(r'(?m)^  pull_request:(?: \{\})?\s*$', header[1])
    tail = header[1][trigger.end():].splitlines()
    if any(line.startswith('    ') for line in tail[:next((i for i, line in enumerate(tail)
                                                         if line.startswith('  ') and not line.startswith('    ')), len(tail))]):
        raise Unreadable('multi-job CI: filtered pull_request triggers are unsupported')
    if re.search(r'''(?m)^(?:defaults|'defaults'|"defaults")\s*:|^\s*(?:<<|'<<'|"<<")\s*:''', text):
        raise Unreadable('multi-job CI: inherited workflow defaults are unsupported')
    try:
        job_start = next(i for i, line in enumerate(lines) if line == 'jobs:')
    except StopIteration as exc:
        raise Unreadable('multi-job CI: jobs mapping is required') from exc
    jobs, job, active = {}, None, None
    for index, line in enumerate(lines[job_start + 1:], job_start + 1):
        match = re.fullmatch(r'  ([a-zA-Z0-9_-]+):', line)
        if match:
            if active:
                raise Unreadable('multi-job CI: a phase region crosses jobs')
            job = match[1]
            if job in jobs:
                raise Unreadable('multi-job CI: duplicate job')
            jobs[job] = {'lines': [], 'regions': []}
        elif line and not line.startswith((' ', '#')):
            if active:
                raise Unreadable('multi-job CI: unterminated phase region')
            job = None
        if job is None:
            continue
        jobs[job]['lines'].append((index, line))
        m = marker.fullmatch(line)
        if m:
            if m[3] != job or len(m[1]) != 6:
                raise Unreadable('multi-job CI: region must name its owning job at step indentation')
            if m[2] == '>>>':
                if active:
                    raise Unreadable('multi-job CI: nested phase regions')
                active = (job, index)
            else:
                if not active or active[0] != job:
                    raise Unreadable('multi-job CI: unmatched phase region')
                # A comment does not end a YAML step. Attributes following END still
                # attach to its last phase and must not escape the contract.
                for following in lines[index + 1:]:
                    if not following.strip() or following.lstrip().startswith('#'):
                        continue
                    if len(following) - len(following.lstrip()) > 6:
                        raise Unreadable('multi-job CI: phase attributes extend past the region')
                    break
                body = lines[active[1] + 1:index]
                rows = phase_region_rows(body)
                if not rows:
                    raise Unreadable('multi-job CI: empty phase region')
                jobs[job]['regions'].append((active[1], rows))
                active = None
        elif 'gantry gate-plan phases' in line:
            raise Unreadable('multi-job CI: mixed or malformed region markers')
    if active:
        raise Unreadable('multi-job CI: unterminated phase region')
    selected = {name for name, info in jobs.items() if info['regions']}
    if not selected:
        raise Unreadable('multi-job CI: no phase jobs')

    def verify_job(name, visiting):
        if name in visiting or name not in jobs:
            raise Unreadable('multi-job CI: cyclic or unknown job dependency')
        own = jobs[name]['lines']
        if any(re.match(r'    (?:[\"\']?(?:if|continue-on-error|defaults|strategy|uses)[\"\']?\s*:|<<\s*:)', line)
               for _, line in own):
            raise Unreadable(f'multi-job CI: conditional/optional/defaulted job {name!r}')
        needs = [line.split(':', 1)[1].strip() for _, line in own if line.startswith('    needs:')]
        if len(needs) > 1:
            raise Unreadable('multi-job CI: duplicate needs')
        for dependency in (needs[0].strip('[]').split(',') if needs else []):
            if not re.fullmatch(r'[a-zA-Z0-9_-]+', dependency.strip()):
                raise Unreadable('multi-job CI: needs must name literal jobs')
            verify_job(dependency.strip(), visiting | {name})
        if name not in selected:
            return
        first = jobs[name]['regions'][0][0]
        steps, current = [], None
        for index, line in own:
            if index >= first:
                break
            if re.match(r'      - (?:name|uses|run):', line):
                current = []
                steps.append(current)
            if current is not None:
                current.append(line.strip())
        if not any(line == '    steps:' for _, line in own):
            raise Unreadable('multi-job CI: phase job requires steps')
        command = 'run: python3 .claude/hooks/gate_contract.py'
        checks = [step for step in steps if step.count(command) == 1 and
                  sum(line.startswith('run:') for line in step) == 1]
        if not checks or not any(not any(re.match(r'''["']?(?:if|continue-on-error)["']?\s*:''', line)
                                         for line in step) for step in checks):
            raise Unreadable(f'multi-job CI: {name!r} requires an unconditional contract step first')
    for name in selected:
        verify_job(name, set())
    return {name: [row for _, rows in jobs[name]['regions'] for row in rows] for name in selected}


def ui_exempt(phases, dependencies=None):
    """Phase names CI never runs (narrow gate mode): every `suite: "ui"` phase, plus every phase
    whose dependents (the plan's `dependencies` map) are ALL exempt — a UI suite's exclusive
    prerequisites, never a test phase (a unit suite a UI suite depends on is still CI's to run).
    Every other check/test phase is one a narrow local gate may defer to CI, so the CI region must
    run it."""
    exempt = {p['name'] for p in phases if p.get('suite') == 'ui'}
    deps = dependencies if isinstance(dependencies, dict) else {}
    for p in reversed(phases):
        users = [m for m, req in deps.items() if isinstance(req, list) and p['name'] in req]
        if p.get('kind') != 'test' and users and all(u in exempt for u in users):
            exempt.add(p['name'])
    return exempt


def ci_problem(text, plan, profiles=None, *, ci_context=False, exempt=frozenset()):
    """Shared CI contract for the installed producer, generator and fleet validator. `exempt`
    (ui_exempt) names the phases a CI region must NOT run."""
    if profiles is not None:
        if multi_job_rows(text) is None:
            return 'explicit CI profiles require named job regions and automatic PR coverage'
        for profile in profiles.values():
            problem = ci_problem(text, profile['phases'], ci_context=True, exempt=exempt)
            if problem:
                return problem
        return ''
    want = [{'name': p['name'], 'run': shlex.join(p['argv']), 'cwd': p['cwd']}
            for p in plan if p['kind'] != 'setup' and p['name'] not in exempt]
    jobs = multi_job_rows(text)
    if jobs is None:
        rows = ci_rows(text)
        return ('workflow has no gantry gate-plan phase region' if rows is None else
                first_difference(CI_FILE, want, rows))
    seen = {}
    expected = {row['name']: row for row in want}
    for job, rows in jobs.items():
        for row in rows:
            name = row['name']
            executor = ['python3', '.claude/hooks/gate_contract.py', '--run-phase', name, '--profile', 'ci']
            if row['run'] == shlex.join(executor):
                if not ci_context:
                    return 'multi-job CI: executor requires explicit CI profiles'
                if row['cwd'] == '.' and name in expected:
                    row = expected[name]
            if name in seen or name not in expected or expected[name] != row:
                return f'multi-job CI: duplicate, unknown or changed phase {name!r}'
            seen[name] = row
        # The plan orders each job's own phases. Independent jobs are not serial promises.
        order = [row['name'] for row in want if row['name'] in {r['name'] for r in rows}]
        if order != [row['name'] for row in rows]:
            return f'multi-job CI: phase order differs in {job!r}'
    missing = expected.keys() - seen.keys()
    return f'multi-job CI: missing phases {sorted(missing)}' if missing else ''


def _show(row):
    if row is None:
        return "(absent)"
    if "run" in row:
        return f"run {row['run']!r} (cwd {row['cwd']})"
    return f"{row['kind']} {shlex.join(row['argv'])} (cwd {row['cwd']})"


def first_difference(where, want, got):
    """'' when equal, else one line naming the first differing step and both sides."""
    for i in range(max(len(want), len(got))):
        w = want[i] if i < len(want) else None
        g = got[i] if i < len(got) else None
        if w != g:
            name = (w or g or {})["name"]
            return (f"{where}: step {i + 1} {name!r} differs from {PLAN_FILE} — "
                    f"plan: {_show(w)}; {where}: {_show(g)}")
    return ""


def check(root):
    """(exit code, lines) for the target at `root`."""
    plan_path, skill_path = root / PLAN_FILE, root / SKILL_FILE
    ci_path = workflow_file(root) if plan_path.is_file() else root / CI_FILE
    skill = skill_rows(skill_path.read_text()) if skill_path.is_file() else None
    ci_text = ci_path.read_text() if ci_path.is_file() else ''
    ci = multi_job_rows(ci_text) or ci_rows(ci_text)
    if not plan_path.is_file():
        if skill is None and ci is None:
            return 0, [f"gate contract: no {PLAN_FILE} and no plan-rendered pieces — nothing to hold"]
        side = SKILL_FILE if skill is not None else CI_FILE
        return 1, [f"gate contract: {side} carries plan phases but {PLAN_FILE} is missing"]
    plan = load_plan(plan_path)
    if skill is None:
        return 1, [f"gate contract: {SKILL_FILE} has no `| name | kind | argv | cwd |` phase table "
                   f"documenting {PLAN_FILE}"]
    if ci is None:
        return 1, [f"gate contract: {CI_FILE} has no '{BEGIN}' region running {PLAN_FILE}"]
    problem = first_difference(SKILL_FILE, plan, skill)
    if not problem:
        raw, local, profiles = read_plan(plan_path)
        problem = ci_problem(ci_text, plan, profiles,
                             exempt=ui_exempt(local, json.loads(raw).get('dependencies')))
    if problem:
        return 1, [f"gate contract: {problem}"]
    if read_plan(plan_path)[2] is not None:
        return 0, [f"gate contract: local skill equals {len(plan)} local phases; "
                   "CI covers its explicit pull_request/default profiles (separate runtime evidence)"]
    return 0, [f"gate contract: {len(plan)} phase(s) — {SKILL_FILE} and {CI_FILE} equal {PLAN_FILE}"]


def main(argv=None):
    ap = argparse.ArgumentParser(description="fail when the gate skill or CI drift from the plan")
    ap.add_argument("--root", default=".", help="the repository root (default: cwd)")
    ap.add_argument('--run-phase')
    ap.add_argument('--profile', choices=('local', 'ci'), default='local')
    a = ap.parse_args(argv)
    try:
        if a.run_phase is not None:
            return execute(Path(a.root).resolve(), a.run_phase, a.profile,
                           os.environ.get('GITHUB_EVENT_NAME', ''), check)
        code, lines = check(Path(a.root))
    except (OSError, Unreadable, ProfileError, ValueError) as e:
        print(f"gate contract: could not run — {e}")
        return 2
    for line in lines:
        print(line)
    return code


if __name__ == "__main__":
    sys.exit(main())
