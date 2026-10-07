import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import {
  MAX_SESSIONS_PER_NUMBER_PER_HOUR,
  MAX_VERIFY_ATTEMPTS,
  RegistrationSessionStore,
} from './session-store.js'

const DB_SUITE = 'registration session store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_registration_store'
  let pool: Pool
  let store: RegistrationSessionStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new RegistrationSessionStore(pool, testConfig())
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions')
  })

  it('never lets concurrent creations for one number exceed the hourly limit', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => store.create('+15550300000', `198.51.100.${i + 1}`)),
    )
    expect(results.filter((r) => r.kind === 'created')).toHaveLength(MAX_SESSIONS_PER_NUMBER_PER_HOUR)
    expect(results.filter((r) => r.kind === 'rate-limited')).toHaveLength(6 - MAX_SESSIONS_PER_NUMBER_PER_HOUR)
  })

  it('never spends more than the attempt budget under concurrent wrong verifies', async () => {
    const created = await store.create('+15550300001', '198.51.100.20')
    if (created.kind !== 'created') throw new Error('expected a session')
    const minted = await store.requestCode(created.sessionId)
    if (minted.kind !== 'minted') throw new Error('expected a code')
    const wrong = String((Number(minted.code) + 1) % 1_000_000).padStart(6, '0')

    const results = await Promise.all(Array.from({ length: 8 }, () => store.verify(created.sessionId, wrong)))
    expect(results.filter((r) => r.kind === 'incorrect')).toHaveLength(MAX_VERIFY_ATTEMPTS)
    expect(results.filter((r) => r.kind === 'burned')).toHaveLength(8 - MAX_VERIFY_ATTEMPTS)
    const { rows } = await pool.query<{ attempts: number }>('SELECT attempts FROM registration_sessions WHERE id = $1', [
      created.sessionId,
    ])
    expect(rows[0]?.attempts).toBe(MAX_VERIFY_ATTEMPTS)
    expect(await store.verify(created.sessionId, minted.code)).toEqual({ kind: 'burned' })
  })

  it('counts down attemptsRemaining on each wrong code', async () => {
    const created = await store.create('+15550300002', '198.51.100.21')
    if (created.kind !== 'created') throw new Error('expected a session')
    const minted = await store.requestCode(created.sessionId)
    if (minted.kind !== 'minted') throw new Error('expected a code')
    const wrong = String((Number(minted.code) + 1) % 1_000_000).padStart(6, '0')
    expect(await store.verify(created.sessionId, wrong)).toEqual({ kind: 'incorrect', attemptsRemaining: 4 })
    expect(await store.verify(created.sessionId, minted.code)).toEqual({ kind: 'verified' })
    expect(await store.verify(created.sessionId, minted.code)).toEqual({ kind: 'already-verified' })
  })
})
