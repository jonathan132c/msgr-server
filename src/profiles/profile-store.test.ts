import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { AVATAR_DELETION_DELAY_SECONDS, AVATAR_MAX_PENDING_UPLOADS, AVATAR_UPLOAD_CLAIM_SECONDS, ProfileStore } from './profile-store.js'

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
    await pool.query('TRUNCATE accounts, avatar_deletions CASCADE')
  })

  /** A bare account row plus its identity key; registration itself is covered by the account suites. */
  async function account(identityKey = Buffer.from([5, 9, 9])): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, Buffer.from(aci)])
    await pool.query('INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2)', [aci, identityKey])
    return aci
  }

  /** Issue each key to `aci`, as upload-url would, so a write can claim it. */
  async function issue(aci: string, ...keys: string[]): Promise<void> {
    for (const key of keys) expect(await store.issueAvatarUpload(aci, key)).toEqual({ kind: 'issued' })
  }

  /** Age an issued key past the claim window. */
  async function expire(key: string): Promise<void> {
    await pool.query(`UPDATE avatar_uploads SET issued_at = now() - make_interval(secs => $2 + 1) WHERE avatar_key = $1`, [key, AVATAR_UPLOAD_CLAIM_SECONDS])
  }

  async function pending(aci: string): Promise<string[]> {
    const { rows } = await pool.query<{ avatar_key: string }>('SELECT avatar_key FROM avatar_uploads WHERE aci = $1 ORDER BY avatar_key', [aci])
    return rows.map((r) => r.avatar_key)
  }

  /** Each deferred re-delete row as [key, seconds from now until delete_after, rounded]. */
  async function deletions(): Promise<Array<[string, number]>> {
    const { rows } = await pool.query<{ avatar_key: string, secs: number }>(
      'SELECT avatar_key, round(extract(epoch FROM delete_after - now()))::int AS secs FROM avatar_deletions ORDER BY avatar_key',
    )
    return rows.map((r) => [r.avatar_key, r.secs])
  }

  const write = (avatarKey: string | null, name = 'n', flagsCiphertext: Buffer | null = null) => ({
    nameCiphertext: Buffer.from(name),
    aboutCiphertext: Buffer.from('a'),
    avatarKey,
    flagsCiphertext,
  })

  it('creates, then replaces, returning the avatar key each write replaced', async () => {
    const aci = await account()
    await issue(aci, 'k1', 'k2')
    expect(await store.upsertProfile(aci, write('k1'))).toEqual({ kind: 'saved', previousAvatarKey: null })
    expect(await store.upsertProfile(aci, write('k2', 'renamed'))).toEqual({ kind: 'saved', previousAvatarKey: 'k1' })
    expect(await store.upsertProfile(aci, write(null))).toEqual({ kind: 'saved', previousAvatarKey: 'k2' })
    expect(await store.upsertProfile(aci, write(null))).toEqual({ kind: 'saved', previousAvatarKey: null })
  })

  it('reads the ciphertexts back byte for byte with the account identity key', async () => {
    const identityKey = Buffer.from([5, 1, 2, 3])
    const aci = await account(identityKey)
    const name = Buffer.from([0, 255, 1, 254])
    await issue(aci, 'k')
    await store.upsertProfile(aci, { nameCiphertext: name, aboutCiphertext: Buffer.from([7]), avatarKey: 'k', flagsCiphertext: null })
    expect(await store.getProfile(aci)).toEqual({
      nameCiphertext: name,
      aboutCiphertext: Buffer.from([7]),
      avatarKey: 'k',
      flagsCiphertext: null,
      identityKey,
      version: expect.any(String),
    })
    expect(await store.getProfile(await account())).toBeUndefined()
  })

  it('MSGR-33.2-SERVER: a null flagsCiphertext KEEPS the stored flags, a new one replaces them, byte for byte', async () => {
    const aci = await account()
    const first = Buffer.from([1, 0, 255, 9, 8, 7])
    const second = Buffer.from([1, 4, 5, 6])
    await store.upsertProfile(aci, write(null, 'n', first))
    expect((await store.getProfile(aci))?.flagsCiphertext?.equals(first)).toBe(true)
    // The later write carries no flags (a linked device, an older client): the stored ones stay.
    await store.upsertProfile(aci, write(null, 'renamed'))
    const kept = await store.getProfile(aci)
    expect(kept?.nameCiphertext.equals(Buffer.from('renamed'))).toBe(true)
    expect(kept?.flagsCiphertext?.equals(first)).toBe(true)
    await store.upsertProfile(aci, write(null, 'renamed', second))
    expect((await store.getProfile(aci))?.flagsCiphertext?.equals(second)).toBe(true)
  })

  it('MSGR-33.2-SERVER: a profile written without flags reads flagsCiphertext null, and a flags-free write still changes the version', async () => {
    const aci = await account()
    await store.upsertProfile(aci, write(null))
    const before = await store.getProfile(aci)
    expect(before?.flagsCiphertext).toBeNull()
    await store.upsertProfile(aci, write(null))
    expect((await store.getProfile(aci))?.version).not.toBe(before?.version)
  })

  /** The row's internal updated_at, in ms: no longer served (MSGR-11.48), so read straight from the table. */
  async function updatedAt(aci: string): Promise<number> {
    const { rows } = await pool.query<{ updated_at: Date }>('SELECT updated_at FROM profiles WHERE aci = $1', [aci])
    return rows[0]?.updated_at.getTime() ?? Number.NaN
  }

  it('MSGR-2.13-SERVER: every write moves updated_at strictly forward by at least 1 ms, an avatar-only change included', async () => {
    const aci = await account()
    await issue(aci, 'a', 'b')
    await store.upsertProfile(aci, write('a'))
    const first = await updatedAt(aci)
    // Only the avatar key changes.
    await store.upsertProfile(aci, write('b'))
    const second = await updatedAt(aci)
    expect(second).toBeGreaterThanOrEqual(first + 1)
    // A wall clock behind the stored value (a stepped-back clock) still moves it forward.
    await pool.query(`UPDATE profiles SET updated_at = now() + interval '1 hour' WHERE aci = $1`, [aci])
    const ahead = await updatedAt(aci)
    await store.upsertProfile(aci, write('b'))
    expect(await updatedAt(aci)).toBe(ahead + 1)
  })

  it('MSGR-11.48-SERVER: every write, an identical rewrite included, gives the profile a fresh random version; a read never changes it', async () => {
    const aci = await account()
    await issue(aci, 'a', 'b')
    const versions: string[] = []
    for (const key of ['a', 'b', 'b']) {
      await store.upsertProfile(aci, write(key))
      const version = (await store.getProfile(aci))?.version ?? ''
      expect(version).toMatch(/^[A-Za-z0-9_-]{22}$/)
      versions.push(version)
    }
    expect(new Set(versions).size).toBe(versions.length)
    expect((await store.getProfile(aci))?.version).toBe(versions[versions.length - 1])
    // The result type carries no write time a route could serialize by accident.
    expect(Object.keys((await store.getProfile(aci)) ?? {})).not.toContain('updatedAt')
  })

  it('is not-found for an account that does not exist, and writes nothing', async () => {
    const aci = randomUUID()
    expect(await store.upsertProfile(aci, write('k'))).toEqual({ kind: 'not-found' })
    const { rows } = await pool.query('SELECT 1 FROM profiles WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  it('serializes concurrent writes for one account, so no replaced avatar key is lost', async () => {
    const aci = await account()
    await issue(aci, 'first', 'b', 'c')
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

  it('MSGR-2.2-SERVER: a write claims an issued key once; a never-issued, another account\'s, reused or expired key is avatar-not-issued and writes nothing', async () => {
    const aci = await account()
    const other = await account()
    await issue(aci, 'mine', 'old')
    await issue(other, 'theirs')
    await expire('old')
    for (const key of ['never-issued', 'theirs', 'old']) {
      expect(await store.upsertProfile(aci, write(key)), key).toEqual({ kind: 'avatar-not-issued' })
    }
    expect(await store.getProfile(aci)).toBeUndefined()
    expect(await store.upsertProfile(aci, write('mine'))).toEqual({ kind: 'saved', previousAvatarKey: null })
    expect(await pending(aci)).toEqual(['old'])
    // Re-sending the current key needs no claim; claiming it again elsewhere is refused.
    expect(await store.upsertProfile(aci, write('mine', 'renamed'))).toEqual({ kind: 'saved', previousAvatarKey: 'mine' })
    expect(await store.upsertProfile(aci, write(null))).toEqual({ kind: 'saved', previousAvatarKey: 'mine' })
    expect(await store.upsertProfile(aci, write('mine'))).toEqual({ kind: 'avatar-not-issued' })
    expect(await pending(other)).toEqual(['theirs'])
  })

  it('MSGR-2.2-SERVER: issueAvatarUpload caps unclaimed keys per account and is not-found for a missing account', async () => {
    const aci = await account()
    const keys = Array.from({ length: AVATAR_MAX_PENDING_UPLOADS }, (_, i) => `p${i}`)
    await issue(aci, ...keys)
    expect(await store.issueAvatarUpload(aci, 'one-too-many')).toEqual({ kind: 'too-many-pending' })
    expect(await pending(aci)).toEqual(keys)
    // Another account is not held by this one's cap.
    await issue(await account(), 'elsewhere')
    // Claiming one frees a slot.
    await store.upsertProfile(aci, write('p0'))
    expect(await store.issueAvatarUpload(aci, 'next')).toEqual({ kind: 'issued' })
    expect(await store.issueAvatarUpload(randomUUID(), 'ghost')).toEqual({ kind: 'not-found' })
  })

  it('MSGR-2.2-SERVER: the sweep removes and returns only keys past the claim window, across accounts', async () => {
    const a = await account()
    const b = await account()
    await issue(a, 'a-fresh', 'a-stale')
    await issue(b, 'b-stale')
    await expire('a-stale')
    await expire('b-stale')
    expect((await store.sweepExpiredAvatarUploads()).sort()).toEqual(['a-stale', 'b-stale'])
    expect(await pending(a)).toEqual(['a-fresh'])
    expect(await pending(b)).toEqual([])
    expect(await store.sweepExpiredAvatarUploads()).toEqual([])
  })

  it('MSGR-2.2-SERVER: a replaced or removed avatar key gets a deferred re-delete about AVATAR_DELETION_DELAY_SECONDS out; a kept key does not', async () => {
    expect(AVATAR_DELETION_DELAY_SECONDS).toBe(600)
    const aci = await account()
    await issue(aci, 'k1', 'k2')
    expect(await store.upsertProfile(aci, write('k1'))).toEqual({ kind: 'saved', previousAvatarKey: null })
    expect(await store.upsertProfile(aci, write('k1', 'renamed'))).toEqual({ kind: 'saved', previousAvatarKey: 'k1' })
    expect(await deletions()).toEqual([])
    await store.upsertProfile(aci, write('k2'))
    await store.upsertProfile(aci, write(null))
    const rows = await deletions()
    expect(rows.map(([key]) => key)).toEqual(['k1', 'k2'])
    for (const [, secs] of rows) {
      expect(secs).toBeGreaterThan(AVATAR_DELETION_DELAY_SECONDS - 30)
      expect(secs).toBeLessThanOrEqual(AVATAR_DELETION_DELAY_SECONDS)
    }
  })

  it('MSGR-2.2-SERVER: sweepDueAvatarDeletions removes and returns only rows past delete_after', async () => {
    await pool.query(
      `INSERT INTO avatar_deletions (avatar_key, delete_after) VALUES ('due', now() - interval '1 second'), ('later', now() + interval '1 minute')`,
    )
    expect(await store.sweepDueAvatarDeletions()).toEqual(['due'])
    expect((await deletions()).map(([key]) => key)).toEqual(['later'])
    expect(await store.sweepDueAvatarDeletions()).toEqual([])
  })
})
