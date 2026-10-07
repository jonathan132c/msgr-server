---
name: quality-gate
description: Use when checking a change is done - runs msgr-server's exact gate (npm ci --ignore-scripts, typecheck, test, build) and reports pass/fail.
---

!`git status --short`

Run from the repo root, in order, stopping at the first failure:

```bash
npm ci --ignore-scripts
npm run typecheck
npm test
npm run build
```

The first three are the gate CI runs; `npm run build` proves dist/ still emits. Report each command's exit code and, on failure, the first failing file:line or test name. A non-zero exit is a real failure: fix the cause, never relax tsconfig strictness, unpin the vitest worker pool, or raise the 20000ms timeouts to make it pass. `npm run lint` is only an alias for typecheck, so it adds nothing here.
