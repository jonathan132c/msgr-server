import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { startSessionSweep, sweepOnce } from './sweep.js'

const DB_SUITE = 'registration session sweep (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('startSessionSweep', () => {
  it('runs sweepOnce on its interval and stops when told', async () => {
    let ran!: () => void
    const firstRun = new Promise<void>((resolve) => {
      ran = resolve
    })
    let calls = 0
    const fakePool = {
      query: async () => {
        calls += 1
        ran()
        return { rowCount: 0 }
      },
    } as unknown as Pool
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startSessionSweep(fakePool, 5, app.log)
    // Wait on the sweep's own signal (its first query), bounded, never a fixed sleep.
    await Promise.race([
      firstRun,
      new Promise((_, reject) => setTimeout(() => reject(new Error('sweep never ran')), 5000)),
    ])
    sweep.stop()
    expect(calls).toBeGreaterThanOrEqual(1)
  })

  it('logs a failed sweep instead of throwing', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const failingPool = { query: async () => Promise.reject(new Error('db down')) } as unknown as Pool
    const sweep = startSessionSweep(failingPool, 5, app.log)
    try {
      await capture.waitFor('sweep failure line', (l) => l['msg'] === 'registration session sweep failed')
    } finally {
      sweep.stop()
    }
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_registration_sweep'
  let pool: Pool

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  async function seed(id: string, expiresAgo: string): Promise<void> {
    await pool.query(
      `INSERT INTO registration_sessions (id, number_hash, expires_at, client_ip, created_at)
       VALUES ($1, $2, now() - $3::interval, '198.51.100.1', now() - $3::interval - interval '15 minutes')`,
      [id, Buffer.alloc(32, 1), expiresAgo],
    )
  }

  it('deletes sessions expired over an hour ago but keeps those still inside the rate window', async () => {
    const old = '00000000-0000-4000-8000-000000000001'
    const recentlyExpired = '00000000-0000-4000-8000-000000000002'
    const live = '00000000-0000-4000-8000-000000000003'
    await seed(old, '61 minutes')
    await seed(recentlyExpired, '30 minutes')
    await seed(live, '-10 minutes')

    expect(await sweepOnce(pool)).toBe(1)
    const { rows } = await pool.query<{ id: string }>('SELECT id FROM registration_sessions ORDER BY id')
    expect(rows.map((r) => r.id)).toEqual([recentlyExpired, live])
  })
})
