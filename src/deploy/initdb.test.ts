import { execFileSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { repoPath } from '../testing/deploy-artifacts.js'

// MSGR-11.3: deploy/initdb/10-app-role.sh, run with a stub psql on PATH that
// records its argv and stdin (no docker or Postgres needed). This pins the
// script's refusals and how the password travels; the SQL itself against a
// live postgres:16 is the 'MSGR-11.3-SERVER — least-privilege DB role' step
// in docs/manual-tests.md.
const script = repoPath('deploy/initdb/10-app-role.sh')

const BASE_ENV = {
  POSTGRES_USER: 'admin',
  POSTGRES_DB: 'msgr',
  APP_DB_USER: 'msgr_app',
  APP_DB_PASSWORD: 'app-pw-4f9c2e',
}

let dir = ''

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'msgr-initdb-'))
  const stub = join(dir, 'psql')
  // printf '%s\n' "$@" records one argv entry per line; cat records the SQL.
  writeFileSync(stub, `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${join(dir, 'argv')}"\ncat > "${join(dir, 'stdin')}"\n`)
  chmodSync(stub, 0o755)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(env: Record<string, string>): { status: number, stderr: string } {
  try {
    execFileSync('bash', [script], {
      env: { PATH: `${dir}:${process.env['PATH'] ?? ''}`, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return { status: 0, stderr: '' }
  } catch (err) {
    const e = err as { status: number, stderr: Buffer }
    return { status: e.status, stderr: String(e.stderr) }
  }
}

function recorded(name: 'argv' | 'stdin'): string {
  return readFileSync(join(dir, name), 'utf8')
}

describe('deploy/initdb/10-app-role.sh', () => {
  it('refuses an empty APP_DB_PASSWORD without calling psql', () => {
    const result = run({ ...BASE_ENV, APP_DB_PASSWORD: '' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('APP_DB_PASSWORD')
    expect(() => recorded('argv')).toThrow()
  })

  it('refuses an empty APP_DB_USER', () => {
    expect(run({ ...BASE_ENV, APP_DB_USER: '' }).status).not.toBe(0)
  })

  it('refuses APP_DB_USER equal to POSTGRES_USER: the server must not connect as the superuser', () => {
    const result = run({ ...BASE_ENV, APP_DB_USER: 'admin' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('POSTGRES_USER')
    expect(() => recorded('argv')).toThrow()
  })

  it('refuses an APP_DB_USER that would need quoting or URL-encoding', () => {
    expect(run({ ...BASE_ENV, APP_DB_USER: 'App"; DROP' }).status).not.toBe(0)
  })

  it('passes the password to psql only as a -v variable, never inside the SQL text', () => {
    expect(run(BASE_ENV).status).toBe(0)
    const argv = recorded('argv').split('\n')
    expect(argv).toContain(`app_password=${BASE_ENV.APP_DB_PASSWORD}`)
    expect(argv).toContain('app_user=msgr_app')
    expect(argv).toContain('ON_ERROR_STOP=1')
    expect(argv).toContain('admin')
    expect(recorded('stdin')).not.toContain(BASE_ENV.APP_DB_PASSWORD)
    expect(recorded('stdin')).toContain(':\'app_password\'')
  })

  it('creates a NOSUPERUSER login role and hands it the database and its existing tables', () => {
    expect(run(BASE_ENV).status).toBe(0)
    const sql = recorded('stdin')
    expect(sql).toMatch(/CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD %L/)
    expect(sql).toMatch(/ALTER ROLE %I LOGIN NOSUPERUSER/)
    expect(sql).toContain('ALTER DATABASE %I OWNER TO %I')
    expect(sql).toContain('ALTER TABLE public.%I OWNER TO %I')
    expect(sql).toContain('\\gexec')
  })
})
