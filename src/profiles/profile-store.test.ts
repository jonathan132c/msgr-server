import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { ProfileStore } from './profile-store.js'

const DB_SUITE = 'profile store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_profile_store'
  let pool: Pool
  let store: ProfileStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new ProfileStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE accounts CASCADE')
  })

  /** A bare account row plus its identity key; registration itself is covered by the account suites. */
  async function account(identityKey = Buffer.from([5, 9, 9])): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, Buffer.from(aci)])
    await pool.query('INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2)', [aci, identityKey])
    return aci
  }

  const write = (avatarKey: string | null, name = 'n') => ({
    nameCiphertext: Buffer.from(name),
    aboutCiphertext: Buffer.from('a'),
    avatarKey,
  })

  it('creates, then replaces, returning the avatar key each write replaced', async () => {
    const aci = await account()
    expect(await store.upsertProfile(aci, write('k1'))).toEqual({ kind: 'saved', previousAvatarKey: null })
    expect(await store.upsertProfile(aci, write('k2', 'renamed'))).toEqual({ kind: 'saved', previousAvatarKey: 'k1' })
    expect(await store.upsertProfile(aci, write(null))).toEqual({ kind: 'saved', previousAvatarKey: 'k2' })
    expect(await store.upsertProfile(aci, write(null))).toEqual({ kind: 'saved', previousAvatarKey: null })
  })

  it('reads the ciphertexts back byte for byte with the account identity key', async () => {
    const identityKey = Buffer.from([5, 1, 2, 3])
    const aci = await account(identityKey)
    const name = Buffer.from([0, 255, 1, 254])
    await store.upsertProfile(aci, { nameCiphertext: name, aboutCiphertext: Buffer.from([7]), avatarKey: 'k' })
    expect(await store.getProfile(aci)).toEqual({ nameCiphertext: name, aboutCiphertext: Buffer.from([7]), avatarKey: 'k', identityKey })
    expect(await store.getProfile(await account())).toBeUndefined()
  })

  it('is not-found for an account that does not exist, and writes nothing', async () => {
    const aci = randomUUID()
    expect(await store.upsertProfile(aci, write('k'))).toEqual({ kind: 'not-found' })
    const { rows } = await pool.query('SELECT 1 FROM profiles WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  it('serializes concurrent writes for one account, so no replaced avatar key is lost', async () => {
    const aci = await account()
    await store.upsertProfile(aci, write('first'))
    const results = await Promise.all([store.upsertProfile(aci, write('b')), store.upsertProfile(aci, write('c'))])
    const previous = results.map((r) => (r.kind === 'saved' ? r.previousAvatarKey : 'not-found')).sort()
    const { rows } = await pool.query<{ avatar_key: string }>('SELECT avatar_key FROM profiles WHERE aci = $1', [aci])
    const winner = rows[0]?.avatar_key
    // One write replaced 'first', the other replaced the loser's key; the
    // survivor is never reported as replaced (it would be deleted).
    const loser = winner === 'b' ? 'c' : 'b'
    expect(previous).toEqual(['first', loser].sort())
  })
})
