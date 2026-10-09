import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openDestination } from '../crypto/destination-seal.js'
import { runMigrations } from '../db/migrate.js'
import { TEST_ENV, announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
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

  it('consume spends a verified session exactly once, even under concurrent calls', async () => {
    const id = await insertVerifiedSession(pool, '+15550300003')
    const results = await Promise.all(Array.from({ length: 4 }, () => store.consume(id)))
    expect(results.filter((r) => r.kind === 'consumed')).toHaveLength(1)
    expect(results.filter((r) => r.kind === 'already-consumed')).toHaveLength(3)
    expect(await store.consume(id)).toEqual({ kind: 'already-consumed' })
    const { rows } = await pool.query<{ consumed: boolean }>(
      'SELECT consumed_at IS NOT NULL AS consumed FROM registration_sessions WHERE id = $1',
      [id],
    )
    expect(rows[0]?.consumed).toBe(true)
  })

  it('consume refuses an unverified, burned or expired session without spending it', async () => {
    const created = await store.create('+15550300004', '198.51.100.22')
    if (created.kind !== 'created') throw new Error('expected a session')
    expect(await store.consume(created.sessionId)).toEqual({ kind: 'not-verified' })

    const burned = await insertVerifiedSession(pool, '+15550300005')
    await pool.query('UPDATE registration_sessions SET attempts = $2 WHERE id = $1', [burned, MAX_VERIFY_ATTEMPTS])
    expect(await store.consume(burned)).toEqual({ kind: 'burned' })

    const expired = await insertVerifiedSession(pool, '+15550300006')
    await pool.query(`UPDATE registration_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired])
    expect(await store.consume(expired)).toEqual({ kind: 'not-found' })
    expect(await store.consume('7c3f2a0e-1b2c-4d5e-8f90-123456789abc')).toEqual({ kind: 'not-found' })

    const { rows } = await pool.query('SELECT 1 FROM registration_sessions WHERE consumed_at IS NOT NULL')
    expect(rows).toHaveLength(0)
  })

  it('returns the number_hash the account is keyed by', async () => {
    const id = await insertVerifiedSession(pool, '+15550300007')
    const result = await store.consume(id)
    if (result.kind !== 'consumed') throw new Error('expected consumed')
    const { rows } = await pool.query<{ number_hash: Buffer }>('SELECT number_hash FROM registration_sessions WHERE id = $1', [id])
    expect(rows[0]?.number_hash.equals(result.numberHash)).toBe(true)
  })

  it('seals the destination under MSGR_DESTINATION_SEAL_SECRET, never the pepper devices may fetch (MSGR-2.3-SERVER)', async () => {
    const created = await store.create('+15550300008', '198.51.100.40')
    if (created.kind !== 'created') throw new Error('expected created')
    const { rows } = await pool.query<{ destination_sealed: Buffer }>(
      'SELECT destination_sealed FROM registration_sessions WHERE id = $1',
      [created.sessionId],
    )
    const sealed = rows[0]?.destination_sealed
    if (sealed === undefined) throw new Error('no sealed destination')
    // GET /v1/discovery/pepper hands NUMBER_HASH_PEPPER to every authenticated device.
    expect(() => openDestination(sealed, created.sessionId, TEST_ENV['NUMBER_HASH_PEPPER'] ?? '')).toThrow()
    expect(openDestination(sealed, created.sessionId, TEST_ENV['MSGR_DESTINATION_SEAL_SECRET'] ?? '')).toBe('+15550300008')
  })
})
