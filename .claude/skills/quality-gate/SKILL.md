---
name: quality-gate
description: Use when checking a change is done - runs msgr-server's exact gate (npm ci --ignore-scripts, typecheck, the test suite against a scratch Postgres via scripts/gate/with-pg.sh, build) and reports pass/fail.
---

The gate is `.claude/gate-plan.json` — the plan file is the contract; this skill documents it. Change the plan, then re-render this table and the CI steps from it; never edit one alone.

| name | kind | argv | cwd |
|---|---|---|---|
| npm-ci | setup | `npm ci --ignore-scripts` | . |
| typecheck | check | `npm run typecheck` | . |
| build | check | `npm run build` | . |
| test | test | `bash scripts/gate/with-pg.sh` | . |

Run from the repository root, in order (cheapest first: every setup, then every check, then every test). Stop at the first required red and report it with the failing output verbatim — fix nothing. A non-zero exit IS the verdict.

**From a delivery lane**: `gate_advisory.py <instance> <repo> --ticket <key> --manifest-plan COMMITTED --manifest-out <manifest>`, then one `--run-phase <name>` per phase; the engine refuses any phase not in the plan, by name.

**Directly**: export the worker ceiling the lane exports, then launch each phase through the installed test-lifecycle wrapper with admission:

```bash
eval "$(python3 .claude/hooks/test_lifecycle.py gate-env | sed 's/^/export /')"
python3 .claude/hooks/test_lifecycle.py run --workspace "$PWD" --cwd . --mode mutate --phase npm-ci --timeout 7200 --admission -- npm ci --ignore-scripts
python3 .claude/hooks/test_lifecycle.py run --workspace "$PWD" --cwd . --mode read --phase typecheck --timeout 7200 --admission -- npm run typecheck
python3 .claude/hooks/test_lifecycle.py run --workspace "$PWD" --cwd . --mode read --phase build --timeout 7200 --admission -- npm run build
python3 .claude/hooks/test_lifecycle.py run --workspace "$PWD" --cwd . --mode read --phase test --timeout 7200 --admission -- bash scripts/gate/with-pg.sh
```

CI executes the explicitly declared `ciProfiles` in `.claude/gate-plan.json`. Its evidence names the selected profile and event; it does not attest the local runtime.

## Project policy reference

The authoritative table above supersedes historical phase names and ordering below. Preserve these project requirements when changing the plan.


!`git status --short`

## Phase manifest — declare EXACTLY these rows, in this order, from the repo root


**Never run `npm test` bare as the gate's test phase.** Without `MSGR_TEST_DATABASE_URL` the database suites print `SKIPPED: …` on stderr and the run is still exit 0 — a green that proves nothing about migrations, schema or any query. If the `test` phase output contains `SKIPPED:`, the phase is RED regardless of exit code: report it as failed and say which suite skipped. Docker is required on the lane host; a missing Docker is a red `test` phase, not a skip.

Report each phase's exit code and, on failure, the first failing file:line or test name. A non-zero exit is a real failure: fix the cause, never relax tsconfig strictness, unpin the vitest worker pool, or raise the 20000ms timeouts to make it pass. `npm run lint` is only an alias for typecheck, so it adds nothing here.
