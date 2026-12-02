// The quality gate's `update-branch` job brings a behind pull request up to date before the suite runs. Strict branch
// protection re-runs CI after every update-branch, so a suite run on a behind head is spent twice. The first job merges
// the base into a behind pull request branch, approves the pull_request run GitHub parks for that push (a
// workflow_dispatch run's checks would never reach the PR's status rollup) and cancels itself; every refusal leaves the branch alone and the suite runs as before. This pins what would fail
// silently: the job is first, `build` waits for it with no condition (nothing is ever skipped), it holds exactly the
// three write scopes and never checks out pull request code, it acts only on a same-repository pull_request run's first
// attempt, passes values through env rather than `${{ }}` in the script, and binds the update to the head it inspected.
import { describe, expect, it } from 'vitest'
import { readRepoFile } from '../testing/deploy-artifacts.js'

const WORKFLOW = '.github/workflows/claude-quality-gate.yml'
const gate = readRepoFile(WORKFLOW)

// Every reason the gate would not update a behind pull request safely; empty when it would. Line-based on purpose:
// it reads the committed text the way gate_contract.py does, so a reshaped job cannot pass by parsing differently.
const SCOPES = ['      actions: write', '      contents: write', '      pull-requests: write']
const GUARDS = ['[ "$EVENT" = pull_request ] || keep', '[ "$HEAD_REPO" = "$GH_REPO" ] || keep',
  '[ "$ATTEMPT" = 1 ] || keep', 'expected_head_sha="$HEAD_SHA"']

function topLevel(text: string, key: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of text.split('\n')) {
    if (/^[A-Za-z_][\w-]*:/.test(line)) { inside = line.split(':')[0] === key; continue }
    if (inside) out.push(line)
  }
  return out
}

function jobNames(text: string): string[] {
  return topLevel(text, 'jobs').filter((l) => /^ {2}[A-Za-z_][\w-]*:\s*$/.test(l)).map((l) => l.trim().replace(/:$/, ''))
}

function jobBlock(text: string, job: string): string[] {
  const out: string[] = []
  let inside = false
  for (const line of topLevel(text, 'jobs')) {
    if (/^ {2}[A-Za-z_][\w-]*:/.test(line)) { inside = line.trim().replace(/:$/, '') === job; continue }
    if (inside) out.push(line)
  }
  return out
}

function permissions(block: string[]): string[] {
  const out: string[] = []
  let inside = false
  for (const line of block) {
    if (/^ {4}[A-Za-z_][\w-]*:/.test(line)) { inside = line.trim() === 'permissions:'; continue }
    if (inside) out.push(line)
  }
  return out.sort()
}

function updateBranchProblems(text: string): string[] {
  if (!jobNames(text).includes('update-branch')) return ['the gate has no update-branch job']
  const problems: string[] = []
  if (jobNames(text)[0] !== 'update-branch') problems.push('update-branch is not the first job')
  const job = jobBlock(text, 'update-branch')
  if (JSON.stringify(permissions(job)) !== JSON.stringify(SCOPES)) problems.push('update-branch permissions differ')
  if (job.some((l) => /^ {4}if:/.test(l))) problems.push('update-branch is conditional')
  const body = job.join('\n')
  if (body.includes('actions/checkout')) problems.push('update-branch checks out pull request code')
  for (const guard of GUARDS) if (!body.includes(guard)) problems.push(`update-branch lacks ${guard}`)
  if ((body.split('        run: |')[1] ?? '').includes('${{')) problems.push('update-branch interpolates an expression into its script')
  const build = jobBlock(text, 'build')
  if (!build.includes('    needs: [update-branch]')) problems.push('build does not wait for update-branch')
  if (build.some((l) => /^ {4}if:/.test(l))) problems.push('build is conditional')
  if (!body.includes('actions/runs/$id/approve')) problems.push('update-branch does not approve the parked pull_request run')
  // A workflow_dispatch run's checks never reach the pull request's status rollup, so the lane would see no CI.
  if (body.includes('gh workflow run')) problems.push('update-branch dispatches a run the pull request cannot see')
  return problems
}

function mutated(old: string, replacement: string): string[] {
  expect(gate).toContain(old)
  return updateBranchProblems(gate.replace(old, replacement))
}

describe(`${WORKFLOW} update-branch`, () => {
  it('updates a behind pull request safely', () => {
    expect(updateBranchProblems(gate)).toEqual([])
  })

  it('goes red when any guarded property is lost', () => {
    expect(mutated('  update-branch:\n', '  update-branch-gone:\n')).not.toEqual([])
    expect(mutated('    needs: [update-branch]\n', '')).not.toEqual([])
    expect(mutated('    needs: [update-branch]\n', '    needs: [update-branch]\n    if: false\n')).not.toEqual([])
    expect(mutated('    steps:\n      - name: Update a behind', '    steps:\n      - uses: actions/checkout@v4\n      - name: Update a behind')).not.toEqual([])
    expect(mutated('      actions: write\n', '      actions: write\n      packages: write\n')).not.toEqual([])
    expect(mutated('[ "$EVENT" = pull_request ] || keep', 'true')).not.toEqual([])
    expect(mutated('keep() { echo', 'echo "${{ github.head_ref }}"\n          keep() { echo')).not.toEqual([])
    expect(mutated('gh api -X POST "repos/$GH_REPO/actions/runs/$id/approve"', 'gh workflow run "$WORKFLOW_FILE" --ref "$HEAD_REF"'))
      .toEqual(expect.arrayContaining(['update-branch does not approve the parked pull_request run', 'update-branch dispatches a run the pull request cannot see']))
    expect(mutated('jobs:\n  update-branch:\n', 'jobs:\n  first:\n    runs-on: ubuntu-latest\n  update-branch:\n')).toContain('update-branch is not the first job')
    expect(mutated('  update-branch:\n    # BEHIND', '  update-branch:\n    if: false\n    # BEHIND')).toContain('update-branch is conditional')
    expect(mutated(`[ "$HEAD_REPO" = "$GH_REPO" ] || keep`, 'true')).toContain(`update-branch lacks [ "$HEAD_REPO" = "$GH_REPO" ] || keep`)
    expect(mutated(`[ "$ATTEMPT" = 1 ] || keep`, 'true')).toContain(`update-branch lacks [ "$ATTEMPT" = 1 ] || keep`)
    expect(mutated(`expected_head_sha="$HEAD_SHA"`, 'true')).toContain(`update-branch lacks expected_head_sha="$HEAD_SHA"`)
  })
})
