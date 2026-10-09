import { afterEach, describe, expect, it, vi } from 'vitest'
import { TEST_ENV } from '../testing/fixtures.js'

// The container entrypoint (MSGR-1.9 AC3), imported under a stubbed env. The
// database and the server module are mocked so each test observes exactly one
// thing: whether the entry let the server start, and what it told stderr.
let mainImported = false

function stubEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value ?? '')
}

function captureStderr(): string[] {
  const written: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    written.push(String(chunk))
    return true
  })
  return written
}

function mockDatabase(runMigrations: () => Promise<unknown>): { ended: () => boolean } {
  let ended = false
  vi.doMock('../db/pool.js', () => ({
    createPool: () => ({
      end: async () => {
        ended = true
      },
    }),
  }))
  vi.doMock('../db/migrate.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../db/migrate.js')>()),
    runMigrations,
  }))
  return { ended: () => ended }
}

async function importEntry(): Promise<void> {
  vi.doMock('./main.js', () => {
    mainImported = true
    return {}
  })
  await import('./entry.js')
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  vi.doUnmock('./main.js')
  vi.doUnmock('../db/pool.js')
  vi.doUnmock('../db/migrate.js')
  vi.resetModules()
  mainImported = false
  process.exitCode = undefined
})

describe('entry.ts (container entrypoint)', () => {
  it('exits non-zero naming DATABASE_URL, and never starts the server, when DATABASE_URL is unset (MSGR-1.9 AC3)', async () => {
    stubEnv(TEST_ENV)
    vi.stubEnv('DATABASE_URL', '')
    const written = captureStderr()
    const runMigrations = vi.fn(async () => ({ applied: [], skipped: 0 }))
    mockDatabase(runMigrations)
    vi.resetModules()
    await importEntry()
    expect(process.exitCode).toBe(1)
    expect(written.join('')).toContain('DATABASE_URL')
    expect(runMigrations).not.toHaveBeenCalled()
    expect(mainImported).toBe(false)
  })

  it('exits non-zero naming the failed migration, and never starts the server, when migration fails', async () => {
    stubEnv(TEST_ENV)
    const written = captureStderr()
    const { MigrationError } = await import('../db/migrate.js')
    const db = mockDatabase(async () => {
      throw new MigrationError('0009_broken.sql failed: syntax error')
    })
    vi.resetModules()
    await importEntry()
    expect(process.exitCode).toBe(1)
    expect(written.join('')).toContain('0009_broken.sql')
    expect(db.ended()).toBe(true)
    expect(mainImported).toBe(false)
  })

  it('never echoes a driver error (which can carry the connection string), only its message', async () => {
    stubEnv(TEST_ENV)
    const written = captureStderr()
    // MSGR-11.3: the error must actually carry the connection string, as a pg
    // driver error can, or the not.toContain checks below could never fail.
    mockDatabase(async () => {
      throw Object.assign(new Error('connect ECONNREFUSED'), { connectionString: TEST_ENV['DATABASE_URL'] })
    })
    vi.resetModules()
    await importEntry()
    expect(process.exitCode).toBe(1)
    expect(written.join('')).toContain('migrate: error: connect ECONNREFUSED')
    expect(written.join('')).not.toContain('secret@db')
    expect(written.join('')).not.toContain(TEST_ENV['DATABASE_URL'])
    expect(mainImported).toBe(false)
  })

  it('starts the server only after migrations succeed', async () => {
    stubEnv(TEST_ENV)
    captureStderr()
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    const db = mockDatabase(async () => {
      // The server must not be imported while migrations are still running.
      expect(mainImported).toBe(false)
      return { applied: ['0001_init.sql'], skipped: 0 }
    })
    vi.resetModules()
    await importEntry()
    expect(process.exitCode).toBeUndefined()
    expect(db.ended()).toBe(true)
    expect(mainImported).toBe(true)
  })
})
