import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parseYaml, readRepoFile, repoPath, yamlAt } from '../testing/deploy-artifacts.js'
import type { YamlNode } from '../testing/deploy-artifacts.js'

const SHA = 'a'.repeat(40)
const dirs: string[] = []
const python = execFileSync('which', ['python3'], { encoding: 'utf8' }).trim()
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'msgr-nightly-'))
  dirs.push(root)
  const bin = join(root, 'bin')
  const state = join(root, 'state')
  mkdirSync(bin)
  mkdirSync(state)
  mkdirSync(join(root, 'scripts/deploy'), { recursive: true })
  mkdirSync(join(root, 'deploy'))
  cpSync(repoPath('scripts/deploy/nightly.sh'), join(root, 'scripts/deploy/nightly.sh'))
  writeFileSync(join(root, 'deploy/.env'), '')
  const executable = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
  executable('flock', 'exit "${LOCK_FAIL:-0}"')
  executable('sleep', 'exit 0')
  executable('sudo', `echo "$*" >> "$TEST_ROOT/sudo-calls"
[[ "\${SUDO_FAIL:-0}" == 0 ]] || exit "$SUDO_FAIL"
[[ "$1" == -n ]] || exit 91
shift
export TEST_ELEVATED=1
exec "$@"`)
  executable('docker', `if [[ "$1" == info ]]; then
  if [[ "\${TEST_ELEVATED:-0}" == 1 ]]; then echo "\${ROOT_DAEMON:-same-daemon}"; else echo same-daemon; fi
  exit 0
fi
if [[ ! -r deploy/.env && "\${TEST_ELEVATED:-0}" != 1 ]]; then echo 'private env unreadable' >&2; exit 1; fi
if [[ "\${TEST_ELEVATED:-0}" == 1 && "$MSGR_BUILD_SHA" != "$EXPECTED_SHA" ]]; then exit 92; fi
echo "$*" >> "$TEST_ROOT/calls"
if [[ -n "\${FAIL_STEP:-}" && "$*" == *"$FAIL_STEP"* ]]; then exit 1; fi
case "$*" in
  *'ps -q postgres'*) echo postgres-id ;;
  *'pg_dump'*) echo backup ;;
esac`)
  executable('curl', 'printf \'{"buildSha":"%s"}\\n\' "${HEALTH_SHA:-$MSGR_BUILD_SHA}"')
  executable('python3', `if [[ "$1" == scripts/deploy/check-turn.py ]]; then exit "\${TURN_FAIL:-0}"; fi\nexec '${python}' "$@"`)
  const run = (extra: Record<string, string> = {}, sha = SHA) => spawnSync('bash', ['scripts/deploy/nightly.sh', sha, 'relay.example.com'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env['PATH'] ?? ''}`, TEST_ROOT: root, EXPECTED_SHA: sha, MSGR_DEPLOY_STATE_DIR: state, ...extra },
  })
  const calls = () => existsSync(join(root, 'calls')) ? readFileSync(join(root, 'calls'), 'utf8') : ''
  return { root, state, run, calls, marker: join(state, 'deployed-sha') }
}

describe('nightly deployment behavior', () => {
  it('backs up before restarting, passes env explicitly, then records the verified commit', () => {
    const f = fixture()
    expect(f.run().status).toBe(0)
    const calls = f.calls()
    expect(calls).toContain('compose --env-file deploy/.env -f deploy/compose.yml config --quiet')
    expect(calls.indexOf('build server')).toBeLessThan(calls.indexOf('pg_dump'))
    expect(calls.indexOf('pg_dump')).toBeLessThan(calls.indexOf('up -d'))
    expect(readFileSync(f.marker, 'utf8').trim()).toBe(SHA)
  })

  it('does no build, backup or restart when the same commit is already healthy', () => {
    const f = fixture()
    writeFileSync(f.marker, SHA)
    expect(f.run().status).toBe(0)
    expect(f.calls()).toBe('')
  })

  it('refuses an unchanged revision when its TURN listener has failed', () => {
    const f = fixture()
    writeFileSync(f.marker, SHA)
    expect(f.run({ TURN_FAIL: '1' }).status).not.toBe(0)
    expect(f.calls()).toBe('')
  })

  it.each(['config --quiet', 'build server', 'pg_dump', 'up -d'])('preserves the previous marker when %s fails', (step) => {
    const f = fixture()
    writeFileSync(f.marker, 'b'.repeat(40))
    expect(f.run({ FAIL_STEP: step }).status).not.toBe(0)
    expect(readFileSync(f.marker, 'utf8')).toBe('b'.repeat(40))
  })

  it('does not call an old revision healthy or mark an unsuccessful deployment', () => {
    const f = fixture()
    expect(f.run({ HEALTH_SHA: 'dev' }).status).not.toBe(0)
    expect(existsSync(f.marker)).toBe(false)
    expect(f.calls()).not.toContain('up -d coturn')
  })

  it('refuses success if TURN TLS never becomes ready', () => {
    const f = fixture()
    expect(f.run({ TURN_FAIL: '1' }).status).not.toBe(0)
    expect(existsSync(f.marker)).toBe(false)
  })

  it('refuses concurrent deployments before touching Docker', () => {
    const f = fixture()
    expect(f.run({ LOCK_FAIL: '1' }).status).not.toBe(0)
    expect(f.calls()).toBe('')
  })

  it('rejects a non-commit identifier', () => {
    const f = fixture()
    expect(f.run({}, 'main').status).not.toBe(0)
    expect(f.calls()).toBe('')
  })
})

describe.skipIf(process.getuid?.() === 0)('private deployment environment', () => {
  function privateEnv() {
    const f = fixture()
    const canonical = join(f.root, 'canonical.env')
    const link = join(f.root, 'deploy/.env')
    const sentinel = 'synthetic-secret-never-log-this'
    writeFileSync(canonical, sentinel, { mode: 0o600 })
    unlinkSync(link)
    symlinkSync(canonical, link)
    chmodSync(canonical, 0)
    const before = statSync(canonical)
    const assertPreserved = () => {
      const after = statSync(canonical)
      expect([after.mode, after.uid, after.gid]).toEqual([before.mode, before.uid, before.gid])
      expect(lstatSync(link).isSymbolicLink()).toBe(true)
      expect(readlinkSync(link)).toBe(canonical)
      chmodSync(canonical, 0o600)
      expect(readFileSync(canonical, 'utf8')).toBe(sentinel)
    }
    return { ...f, assertPreserved, sentinel }
  }

  it('uses only noninteractive privileged Compose for an unreadable symlink, preserving SHA and secrets', () => {
    const f = privateEnv()
    const result = f.run()
    expect(result.status).toBe(0)
    expect(readFileSync(join(f.root, 'sudo-calls'), 'utf8')).toContain(`-n env MSGR_BUILD_SHA=${SHA} docker compose --env-file deploy/.env -f deploy/compose.yml config --quiet`)
    expect(readFileSync(join(f.root, 'sudo-calls'), 'utf8').split('\n')[0]).toBe(`-n env MSGR_BUILD_SHA=${SHA} docker info --format {{.ID}}`)
    expect(readFileSync(f.marker, 'utf8').trim()).toBe(SHA)
    expect(result.stdout + result.stderr + f.calls() + readFileSync(join(f.root, 'sudo-calls'), 'utf8')).not.toContain(f.sentinel)
    f.assertPreserved()
  })

  it.each([
    { SUDO_FAIL: '1' },
    { SUDO_FAIL: '127' },
    { ROOT_DAEMON: 'different-daemon' },
    { FAIL_STEP: 'config --quiet' },
  ])('fails before deployment mutation when elevation cannot preflight: %j', (env) => {
    const f = privateEnv()
    writeFileSync(f.marker, 'b'.repeat(40))
    const result = f.run(env)
    expect(result.status).not.toBe(0)
    expect(f.calls()).not.toMatch(/build server|pg_dump|up -d/)
    expect(readFileSync(f.marker, 'utf8')).toBe('b'.repeat(40))
    expect(result.stdout + result.stderr).not.toContain(f.sentinel)
    f.assertPreserved()
  })

  it('keeps readable environments on the ordinary Docker path', () => {
    const f = fixture()
    expect(f.run({ SUDO_FAIL: '1' }).status).toBe(0)
    expect(existsSync(join(f.root, 'sudo-calls'))).toBe(false)
  })
})

describe('nightly workflow signal', () => {
  const workflow = readRepoFile('.github/workflows/deploy.yml')
  const jobs = parseYaml(workflow).find((node) => node.key === 'jobs')?.children ?? []
  const runs = (job: YamlNode | undefined) => (yamlAt(job?.children ?? [], 'steps')?.children ?? [])
    .map((step) => yamlAt(step.children, 'run')?.value ?? '')
    .filter((run) => run !== '')

  it('runs nightly and manually on main, deploying only the exact commit its own gate job tested', () => {
    expect(workflow).toContain("cron: '37 9 * * *'")
    expect(workflow).toContain('workflow_dispatch: {}')
    expect(workflow).not.toMatch(/^  push:/m)
    expect(workflow).toContain("github.ref == 'refs/heads/main'")
    // The deploy waits on no other workflow's run (a schedule has no PR run to wait on, and the merge
    // authority — hosted or local CI — may change), so the gate runs here instead.
    expect(workflow).not.toContain('claude-quality-gate.yml/runs')
    expect(yamlAt(jobs, 'deploy', 'needs')?.value).toBe('gate')
    expect(workflow).toContain('ref: ${{ needs.gate.outputs.sha }}')
    expect(workflow).toContain('sha=$(git rev-parse HEAD)')
    expect(workflow).toContain('test "$sha" = \'${{ needs.gate.outputs.sha }}\'')
    expect(workflow).toContain('git archive HEAD')
    expect(workflow).toContain('nightly.sh')
    expect(workflow).toContain('StrictHostKeyChecking yes')
    expect(workflow).toContain('cancel-in-progress: false')
  })

  it('gates with the same commands, database and image as the quality-gate workflow', () => {
    const gate = yamlAt(jobs, 'gate')
    const build = yamlAt(parseYaml(readRepoFile('.github/workflows/claude-quality-gate.yml')), 'jobs', 'build')
    expect(build).toBeDefined()
    // Every gate command, in order; the one extra step records the revision for the deploy job.
    const extra = runs(gate).filter((run) => !runs(build).includes(run))
    expect(extra).toEqual(['echo "sha=$(git rev-parse HEAD)" >> "$GITHUB_OUTPUT"'])
    expect(runs(gate).filter((run) => run !== extra[0])).toEqual(runs(build))
    expect(yamlAt(gate?.children ?? [], 'services', 'postgres', 'image')?.value)
      .toBe(yamlAt(build?.children ?? [], 'services', 'postgres', 'image')?.value)
    // Both jobs run the test phase through the gate-plan executor, so the database URL lives in the
    // plan's CI profiles; every profile must point it at the service both jobs declare.
    const serviceEnv = (job: YamlNode | undefined, key: string) => yamlAt(job?.children ?? [], 'services', 'postgres', 'env', key)?.value
    for (const key of ['POSTGRES_PASSWORD', 'POSTGRES_DB']) expect(serviceEnv(gate, key)).toBe(serviceEnv(build, key))
    const plan = JSON.parse(readRepoFile('.claude/gate-plan.json')) as { ciProfiles: Record<string, { phases: { name: string, argv: string[] }[] }> }
    const url = `MSGR_TEST_DATABASE_URL=postgres://postgres:${serviceEnv(gate, 'POSTGRES_PASSWORD')}@localhost:5432/${serviceEnv(gate, 'POSTGRES_DB')}`
    for (const profile of ['pull_request', 'default']) {
      expect(plan.ciProfiles[profile]?.phases.find((phase) => phase.name === 'test')?.argv).toEqual(['env', url, 'npm', 'run', 'test:coverage'])
    }
    const nodeVersion = (job: YamlNode | undefined) => (yamlAt(job?.children ?? [], 'steps')?.children ?? [])
      .map((step) => yamlAt(step.children, 'with', 'node-version')?.value).find((v) => v !== undefined)
    expect(nodeVersion(gate)).toBeDefined()
    expect(nodeVersion(gate)).toBe(nodeVersion(build))
  })

  it('lets no gate step be skipped or forgiven', () => {
    const gate = yamlAt(jobs, 'gate')
    expect(yamlAt(gate?.children ?? [], 'continue-on-error')).toBeUndefined()
    const steps = yamlAt(gate?.children ?? [], 'steps')?.children ?? []
    expect(steps.length).toBeGreaterThan(10)
    for (const step of steps) {
      expect(yamlAt(step.children, 'continue-on-error')).toBeUndefined()
      expect(yamlAt(step.children, 'if')).toBeUndefined()
    }
  })
})
