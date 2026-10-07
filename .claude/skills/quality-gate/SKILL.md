---
name: quality-gate
description: Use when checking a change is done - runs msgr-server's exact gate (npm ci --ignore-scripts, typecheck, the test suite against a scratch Postgres via scripts/gate/with-pg.sh, build) and reports pass/fail.
---

!`git status --short`

## Phase manifest — declare EXACTLY these rows, in this order, from the repo root

| name | kind | argv | what it proves |
|---|---|---|---|
| `npm-ci` | setup | `npm ci --ignore-scripts` | the lockfile installs |
| `typecheck` | check | `npm run typecheck` | `tsc --noEmit` under the strict tsconfig |
| `test` | test | `bash scripts/gate/with-pg.sh` | the WHOLE vitest suite, database suites included: the script starts a throwaway `postgres:16-alpine`, exports `MSGR_TEST_DATABASE_URL`, runs `npm test`, removes the container (an already-set `MSGR_TEST_DATABASE_URL`, as in CI, is used as is) |
| `build` | check | `npm run build` | `dist/` still emits |

**Never run `npm test` bare as the gate's test phase.** Without `MSGR_TEST_DATABASE_URL` the database suites print `SKIPPED: …` on stderr and the run is still exit 0 — a green that proves nothing about migrations, schema or any query. If the `test` phase output contains `SKIPPED:`, the phase is RED regardless of exit code: report it as failed and say which suite skipped. Docker is required on the lane host; a missing Docker is a red `test` phase, not a skip.

Report each phase's exit code and, on failure, the first failing file:line or test name. A non-zero exit is a real failure: fix the cause, never relax tsconfig strictness, unpin the vitest worker pool, or raise the 20000ms timeouts to make it pass. `npm run lint` is only an alias for typecheck, so it adds nothing here.
