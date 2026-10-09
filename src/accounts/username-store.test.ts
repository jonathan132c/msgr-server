import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { canonicalUsername, usernameHash } from '../crypto/username-hash.js'
import { runMigrations } from '../db/migrate.js'
import { UsernameLinkStore } from './username-link-store.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { RESERVATION_MINUTES, UsernameStore } from './username-store.js'
import type { ReserveResult } from './username-store.js'

const DB_SUITE = 'username store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_username_store'
  let pool: Pool

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account row written directly: registration itself is MSGR-1.4's suite. */
  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    return aci
  }

  /** An account that already holds nickname.NN, confirmed. */
  async function holder(nickname: string, discriminator: number): Promise<string> {
    const aci = await account()
    const username = canonicalUsername(nickname, discriminator)
    await pool.query('UPDATE accounts SET username = $2, username_hash = $3 WHERE aci = $1', [aci, username, usernameHash(username)])
    return aci
  }

  function reserved(result: ReserveResult): { username: string, reservationToken: string } {
    if (result.kind !== 'reserved') throw new Error(`expected reserved, got ${result.kind}`)
    return result
  }

  function discriminatorOf(username: string): number {
    return Number(username.slice(username.lastIndexOf('.') + 1))
  }

  async function usernameOf(aci: string): Promise<{ username: string | null, username_hash: Buffer | null }> {
    const { rows } = await pool.query<{ username: string | null, username_hash: Buffer | null }>(
      'SELECT username, username_hash FROM accounts WHERE aci = $1',
      [aci],
    )
    const row = rows[0]
    if (row === undefined) throw new Error('account vanished')
    return row
  }

  it('reserves nickname.NN for 5 minutes on the database clock and confirms it with the hash of the canonical name', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    const { username, reservationToken } = reserved(await store.reserve(aci, 'rowan'))
    expect(username).toMatch(/^rowan\.(0[1-9]|[1-9]\d)$/)
    expect(reservationToken.length).toBeGreaterThanOrEqual(32)

    const { rows } = await pool.query<{ minutes: number, token_hash: Buffer }>(
      `SELECT round(extract(epoch FROM expires_at - created_at) / 60)::int AS minutes, token_hash
       FROM username_reservations WHERE aci = $1`,
      [aci],
    )
    expect(rows[0]?.minutes).toBe(RESERVATION_MINUTES)
    // Only the token's hash is stored, never the token.
    expect(rows[0]?.token_hash.toString('utf8')).not.toContain(reservationToken)

    expect(await store.confirm(aci, reservationToken)).toEqual({ kind: 'confirmed', username })
    const after = await usernameOf(aci)
    expect(after.username).toBe(username)
    expect(after.username_hash?.equals(usernameHash(username))).toBe(true)
    expect(await store.lookupByHash(usernameHash(username))).toEqual({ kind: 'found', aci })
    // The reservation is spent: the same token cannot confirm twice.
    expect(await store.confirm(aci, reservationToken)).toEqual({ kind: 'expired' })
  })

  it('refuses an expired reservation and leaves the username unchanged', async () => {
    const store = new UsernameStore(pool)
    const aci = await holder('old', 12)
    const { reservationToken } = reserved(await store.reserve(aci, 'rowan'))
    await pool.query("UPDATE username_reservations SET expires_at = now() - interval '1 second' WHERE aci = $1", [aci])
    expect(await store.confirm(aci, reservationToken)).toEqual({ kind: 'expired' })
    expect((await usernameOf(aci)).username).toBe('old.12')
  })

  it('answers an unknown token and another account\'s token exactly like an expired one', async () => {
    const store = new UsernameStore(pool)
    const owner = await account()
    const other = await account()
    const { reservationToken } = reserved(await store.reserve(owner, 'rowan'))
    expect(await store.confirm(owner, 'not-a-token')).toEqual({ kind: 'expired' })
    expect(await store.confirm(other, reservationToken)).toEqual({ kind: 'expired' })
    expect((await usernameOf(other)).username).toBeNull()
  })

  it('replaces the account\'s previous username on confirm, freeing its discriminator', async () => {
    const store = new UsernameStore(pool, { randomIndex: () => 0 })
    const aci = await account()
    const first = reserved(await store.reserve(aci, 'rowan'))
    await store.confirm(aci, first.reservationToken)
    const second = reserved(await store.reserve(aci, 'ember'))
    await store.confirm(aci, second.reservationToken)
    expect((await usernameOf(aci)).username).toBe('ember.01')
    expect(await store.lookupByHash(usernameHash(first.username))).toEqual({ kind: 'not-found' })
    // rowan.01 is free again.
    expect(reserved(await store.reserve(await account(), 'rowan')).username).toBe('rowan.01')
  })

  it('a new reserve replaces the account\'s pending one', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    const first = reserved(await store.reserve(aci, 'rowan'))
    reserved(await store.reserve(aci, 'ember'))
    expect(await store.confirm(aci, first.reservationToken)).toEqual({ kind: 'expired' })
  })

  it('never hands out a discriminator held by a confirmed username or a live reservation', async () => {
    const store = new UsernameStore(pool, { randomIndex: () => 0 })
    await holder('rowan', 1)
    await holder('rowan', 2)
    // A live reservation of another account holds 03.
    reserved(await store.reserve(await account(), 'rowan'))
    expect(reserved(await store.reserve(await account(), 'rowan')).username).toBe('rowan.04')
    // '_' is a LIKE wildcard: rowan.01 must not count against the nickname row_n.
    expect(reserved(await store.reserve(await account(), 'row_n')).username).toBe('row_n.01')
  })

  it('reuses a discriminator whose reservation expired', async () => {
    const store = new UsernameStore(pool, { randomIndex: () => 0 })
    const lapsed = await account()
    expect(reserved(await store.reserve(lapsed, 'rowan')).username).toBe('rowan.01')
    await pool.query("UPDATE username_reservations SET expires_at = now() - interval '1 second' WHERE aci = $1", [lapsed])
    expect(reserved(await store.reserve(await account(), 'rowan')).username).toBe('rowan.01')
  })

  it('gives two accounts reserving the same nickname different discriminators, even concurrently', async () => {
    // A picker that always wants the first free slot: without the per-nickname
    // lock both transactions would choose 01 and one would fail on the UNIQUE backstop.
    const store = new UsernameStore(pool, { randomIndex: () => 0 })
    const [a, b, c, d] = await Promise.all([account(), account(), account(), account()])
    const results = await Promise.all([a, b, c, d].map(async (aci) => reserved(await store.reserve(aci, 'rowan')).username))
    expect(new Set(results).size).toBe(4)
    expect([...results].sort()).toEqual(['rowan.01', 'rowan.02', 'rowan.03', 'rowan.04'])
  })

  it('reports exhaustion when all 99 discriminators are taken', async () => {
    const store = new UsernameStore(pool)
    for (let d = 1; d <= 99; d += 1) await holder('rowan', d)
    expect(await store.reserve(await account(), 'rowan')).toEqual({ kind: 'exhausted' })
  })

  it('deleting a username drops its hash and frees its discriminator for a later reservation', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    const { username, reservationToken } = reserved(await store.reserve(aci, 'rowan'))
    await store.confirm(aci, reservationToken)
    const freed = discriminatorOf(username)
    for (let d = 1; d <= 99; d += 1) if (d !== freed) await holder('rowan', d)

    await store.deleteUsername(aci)
    expect(await usernameOf(aci)).toEqual({ username: null, username_hash: null })
    expect(await store.lookupByHash(usernameHash(username))).toEqual({ kind: 'not-found' })
    // Every other slot is held, so the only possible answer is the freed one.
    expect(reserved(await store.reserve(await account(), 'rowan')).username).toBe(username)
  })

  it('deleting also drops a pending reservation, and is idempotent', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    const { reservationToken } = reserved(await store.reserve(aci, 'rowan'))
    await store.deleteUsername(aci)
    await store.deleteUsername(aci)
    expect(await store.confirm(aci, reservationToken)).toEqual({ kind: 'expired' })
  })

  /** Mint a username link (MSGR-2.4) for an account that holds a username; returns the raw id. */
  async function linkFor(aci: string): Promise<Buffer> {
    const result = await new UsernameLinkStore(pool).setLink(aci, Buffer.from('ciphertext'))
    if (result.kind !== 'created') throw new Error(`expected created, got ${result.kind}`)
    return Buffer.from(result.linkId, 'hex')
  }

  it('deleting a username also revokes its username link (MSGR-2.4)', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    await store.confirm(aci, reserved(await store.reserve(aci, 'rowan')).reservationToken)
    const linkId = await linkFor(aci)
    await store.deleteUsername(aci)
    expect(await new UsernameLinkStore(pool).resolve(linkId)).toEqual({ kind: 'not-found' })
  })

  it('confirming a new username revokes the link that carried the old one (MSGR-2.4)', async () => {
    const store = new UsernameStore(pool)
    const aci = await account()
    await store.confirm(aci, reserved(await store.reserve(aci, 'rowan')).reservationToken)
    const linkId = await linkFor(aci)
    await store.confirm(aci, reserved(await store.reserve(aci, 'ember')).reservationToken)
    expect(await new UsernameLinkStore(pool).resolve(linkId)).toEqual({ kind: 'not-found' })
  })
})
