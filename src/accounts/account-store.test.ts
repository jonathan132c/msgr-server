import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashCode, verifyCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { AVATAR_DELETION_DELAY_SECONDS } from '../profiles/profile-store.js'
import { MAX_VERIFY_ATTEMPTS } from '../registration/session-store.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { AccountStore, PRIMARY_DEVICE_ID, REGISTRATION_LOCK_DAYS } from './account-store.js'
import type { NewRegistration } from './account-store.js'

// The real hash and verify, wrapped so a test can count Argon2id hashes (ESM exports cannot be spied directly).
vi.mock('../crypto/code-hash.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../crypto/code-hash.js')>()
  return { ...real, hashCode: vi.fn(real.hashCode) }
})

const DB_SUITE = 'account store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789'

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_account_store'
  let pool: Pool
  let store: AccountStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new AccountStore(pool, testConfig())
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts, avatar_deletions, attachments CASCADE')
  })

  function registration(sessionId: string, extra: Partial<NewRegistration> = {}): NewRegistration {
    return {
      sessionId,
      identityKey: Buffer.from([5, ...Array.from({ length: 32 }, (_, i) => i)]),
      registrationId: 1234,
      deviceName: 'Pixel 8',
      devicePassword: PASSWORD,
      ...extra,
    }
  }

  async function registered(e164: string, extra: Partial<NewRegistration> = {}): Promise<string> {
    const result = await store.register(registration(await insertVerifiedSession(pool, e164), extra))
    if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
    return result.aci
  }

  async function count(table: string, aci: string, column = 'aci'): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [aci])
    return rows[0]?.n ?? 0
  }

  it('creates the account, identity key and device 1 with an Argon2id password hash, and spends the session', async () => {
    const sessionId = await insertVerifiedSession(pool, '+15550400001')
    const result = await store.register(registration(sessionId))
    expect(result).toMatchObject({ kind: 'registered', deviceId: PRIMARY_DEVICE_ID })
    if (result.kind !== 'registered') return

    const { rows } = await pool.query<{ password_hash: string, registration_id: number, name_ciphertext: Buffer }>(
      'SELECT password_hash, registration_id, name_ciphertext FROM devices WHERE aci = $1',
      [result.aci],
    )
    expect(rows).toHaveLength(1)
    const device = rows[0]
    expect(device?.password_hash).not.toBe(PASSWORD)
    expect(device?.password_hash.startsWith('$argon2id$')).toBe(true)
    expect(await verifyCode(PASSWORD, device?.password_hash ?? '')).toBe(true)
    expect(device?.registration_id).toBe(1234)
    expect(await count('identity_keys', result.aci)).toBe(1)

    // Single use: the same session cannot register again.
    expect(await store.register(registration(sessionId))).toEqual({ kind: 'already-consumed' })
  })

  it('refuses an unknown, unverified or expired session and leaves it unconsumed', async () => {
    expect(await store.register(registration(randomUUID()))).toEqual({ kind: 'not-found' })
    const unverified = await insertVerifiedSession(pool, '+15550400002')
    await pool.query('UPDATE registration_sessions SET verified_at = NULL WHERE id = $1', [unverified])
    expect(await store.register(registration(unverified))).toEqual({ kind: 'not-verified' })
    const expired = await insertVerifiedSession(pool, '+15550400003')
    await pool.query(`UPDATE registration_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [expired])
    expect(await store.register(registration(expired))).toEqual({ kind: 'not-found' })
    const { rows } = await pool.query('SELECT 1 FROM registration_sessions WHERE consumed_at IS NOT NULL')
    expect(rows).toHaveLength(0)
  })

  it('refuses an unknown or already-consumed session before any Argon2id work', async () => {
    const hashes = vi.mocked(hashCode)
    hashes.mockClear()
    expect(await store.register(registration(randomUUID()))).toEqual({ kind: 'not-found' })
    expect(hashes).not.toHaveBeenCalled()

    const sessionId = await insertVerifiedSession(pool, '+15550400010')
    expect((await store.register(registration(sessionId))).kind).toBe('registered')
    hashes.mockClear()
    expect(await store.register(registration(sessionId))).toEqual({ kind: 'already-consumed' })
    expect(hashes).not.toHaveBeenCalled()
  })

  it('serializes two concurrent first registrations of one number into one account', async () => {
    const a = await insertVerifiedSession(pool, '+15550400004')
    const b = await insertVerifiedSession(pool, '+15550400004')
    const results = await Promise.all([store.register(registration(a)), store.register(registration(b))])
    expect(results.map((r) => r.kind)).toEqual(['registered', 'registered'])
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM accounts')
    expect(rows[0]?.n).toBe(1)
  })

  it('locks re-registration for 7 days without a PIN, then lets it through and clears the stale lock', async () => {
    const aci = await registered('+15550400005')
    expect(await store.setLock(aci, '1234')).toBe(true)

    const blocked = await store.register(registration(await insertVerifiedSession(pool, '+15550400005')))
    expect(blocked.kind).toBe('lock-required')
    if (blocked.kind !== 'lock-required') return
    expect(blocked.timeRemainingMs).toBeGreaterThan((REGISTRATION_LOCK_DAYS * 24 * 3600 - 60) * 1000)
    expect(blocked.timeRemainingMs).toBeLessThanOrEqual(REGISTRATION_LOCK_DAYS * 24 * 3600 * 1000)

    // Move the lock's age past 7 days on the DB clock.
    await pool.query(`UPDATE accounts SET registration_lock_at = now() - interval '7 days 1 second' WHERE aci = $1`, [aci])
    const through = await store.register(registration(await insertVerifiedSession(pool, '+15550400005')))
    expect(through).toEqual({ kind: 'registered', aci, deviceId: 1 })
    const { rows } = await pool.query('SELECT registration_lock_hash, registration_lock_at FROM accounts WHERE aci = $1', [aci])
    expect(rows[0]).toEqual({ registration_lock_hash: null, registration_lock_at: null })
  })

  it('a wrong PIN changes nothing but spends a session attempt; the budget then burns the session', async () => {
    const aci = await registered('+15550400006')
    await store.setLock(aci, '1234')
    const sessionId = await insertVerifiedSession(pool, '+15550400006')
    for (let i = 1; i < MAX_VERIFY_ATTEMPTS; i += 1) {
      expect((await store.register(registration(sessionId, { pin: '9999' }))).kind).toBe('lock-wrong-pin')
    }
    expect((await store.register(registration(sessionId, { pin: '9999' }))).kind).toBe('lock-wrong-pin')
    // Even the right PIN is refused once the session is burned.
    expect(await store.register(registration(sessionId, { pin: '1234' }))).toEqual({ kind: 'burned' })
    expect(await count('devices', aci)).toBe(1)
  })

  it('a correct PIN re-registers: devices, prekeys and queued envelopes are gone, a new device 1 exists, the lock stays', async () => {
    const aci = await registered('+15550400007')
    await store.setLock(aci, '1234')
    await pool.query(`INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, 'old', 77)`, [aci])
    await pool.query(
      `INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, 1, 1, '\\x01'), ($1, 2, 1, '\\x02')`,
      [aci],
    )
    await pool.query(`INSERT INTO signed_prekeys (aci, device_id, key_id, public_key, signature) VALUES ($1, 1, 1, '\\x01', '\\x01')`, [aci])
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
       VALUES ($1, $2, 1, 1, '\\x00', now() + interval '1 day'), ($3, $2, 2, 1, '\\x00', now() + interval '1 day')`,
      [randomUUID(), aci, randomUUID()],
    )
    const { rows: before } = await pool.query<{ password_hash: string }>('SELECT password_hash FROM devices WHERE aci = $1 AND device_id = 1', [aci])

    const result = await store.register(
      registration(await insertVerifiedSession(pool, '+15550400007'), { pin: '1234', devicePassword: 'a-brand-new-password-42' }),
    )
    expect(result).toEqual({ kind: 'registered', aci, deviceId: 1 })
    const { rows: devices } = await pool.query<{ device_id: number, password_hash: string }>(
      'SELECT device_id, password_hash FROM devices WHERE aci = $1',
      [aci],
    )
    expect(devices.map((d) => d.device_id)).toEqual([1])
    expect(devices[0]?.password_hash).not.toBe(before[0]?.password_hash)
    expect(await verifyCode('a-brand-new-password-42', devices[0]?.password_hash ?? '')).toBe(true)
    expect(await count('one_time_prekeys', aci)).toBe(0)
    expect(await count('signed_prekeys', aci)).toBe(0)
    expect(await count('messages', aci, 'destination_aci')).toBe(0)
    const { rows: lock } = await pool.query<{ locked: boolean }>(
      'SELECT registration_lock_hash IS NOT NULL AS locked FROM accounts WHERE aci = $1',
      [aci],
    )
    expect(lock[0]?.locked).toBe(true)
  })

  it('clearLock removes the lock so re-registration needs no PIN', async () => {
    const aci = await registered('+15550400008')
    await store.setLock(aci, '1234')
    expect(await store.clearLock(aci)).toBe(true)
    const result = await store.register(registration(await insertVerifiedSession(pool, '+15550400008')))
    expect(result.kind).toBe('registered')
  })

  it('setDiscoverability: a new account is discoverable by number, and the flag round-trips (MSGR-2.3-SERVER)', async () => {
    const aci = await registered('+15550400011')
    const flag = async (): Promise<boolean | undefined> => {
      const { rows } = await pool.query<{ d: boolean }>('SELECT discoverable_by_number AS d FROM accounts WHERE aci = $1', [aci])
      return rows[0]?.d
    }
    expect(await flag()).toBe(true)
    expect(await store.setDiscoverability(aci, false)).toBe(true)
    expect(await flag()).toBe(false)
    expect(await store.setDiscoverability(aci, true)).toBe(true)
    expect(await flag()).toBe(true)
    expect(await store.setDiscoverability(randomUUID(), false)).toBe(false)
  })

  it('verifyDevice accepts only the right password for an existing device', async () => {
    const aci = await registered('+15550400009')
    expect(await store.verifyDevice(aci, 1, PASSWORD)).toEqual({ kind: 'ok' })
    expect(await store.verifyDevice(aci, 1, 'wrong-password-0000')).toEqual({ kind: 'unauthorized' })
    expect(await store.verifyDevice(aci, 2, PASSWORD)).toEqual({ kind: 'unauthorized' })
    expect(await store.verifyDevice(randomUUID(), 1, PASSWORD)).toEqual({ kind: 'unauthorized' })
  })

  it('touchLastSeen writes at most once per minute (database clock)', async () => {
    const aci = await registered('+15550400010')
    // A fresh device was just seen: no write.
    expect(await store.touchLastSeen(aci, 1)).toBe(false)
    await pool.query(`UPDATE devices SET last_seen_at = now() - interval '61 seconds' WHERE aci = $1`, [aci])
    expect(await store.touchLastSeen(aci, 1)).toBe(true)
    expect(await store.touchLastSeen(aci, 1)).toBe(false)
    const { rows } = await pool.query<{ fresh: boolean }>(
      `SELECT last_seen_at > now() - interval '5 seconds' AS fresh FROM devices WHERE aci = $1`,
      [aci],
    )
    expect(rows[0]?.fresh).toBe(true)
  })

  it('MSGR-2.10 AC2: deleteAccount frees the number, and registering it again creates a fresh account with a new aci', async () => {
    const first = await registered('+15550400020')
    await store.setLock(first, '1234')
    expect(await store.deleteAccount(first)).toEqual({ kind: 'deleted', avatarKeys: [] })
    expect(await count('accounts', first)).toBe(0)
    expect(await count('identity_keys', first)).toBe(0)

    // No PIN: the deleted account's registration lock went with it.
    const again = await store.register(registration(await insertVerifiedSession(pool, '+15550400020')))
    expect(again).toMatchObject({ kind: 'registered', deviceId: PRIMARY_DEVICE_ID })
    if (again.kind !== 'registered') return
    expect(again.aci).not.toBe(first)
    expect(await count('accounts', again.aci)).toBe(1)
    expect(await count('devices', again.aci)).toBe(1)
    expect(await count('accounts', first)).toBe(0)
  })

  it('deleteAccount deletes envelopes queued FOR the account but not ones it sent, and leaves other accounts alone', async () => {
    const leaver = await registered('+15550400021')
    const other = await registered('+15550400022')
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id, type, content, expires_at)
       VALUES ($1, $2, 1, $3, 1, 1, '\\x00', now() + interval '1 day'), ($4, $3, 1, $2, 1, 1, '\\x00', now() + interval '1 day')`,
      [randomUUID(), leaver, other, randomUUID()],
    )
    expect(await store.deleteAccount(leaver)).toEqual({ kind: 'deleted', avatarKeys: [] })
    expect(await count('messages', leaver, 'destination_aci')).toBe(0)
    expect(await count('messages', other, 'destination_aci')).toBe(1)
    expect(await count('accounts', other)).toBe(1)
    expect(await count('devices', other)).toBe(1)
  })

  it('MSGR-2.5 AC4: deleteAccount leaves no block row naming the account, in either direction, and keeps others\' blocks', async () => {
    const a = await registered('+15550400025')
    const b = await registered('+15550400026')
    const c = randomUUID()
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2), ($2, $1), ($2, $3)', [a, b, c])
    expect(await store.deleteAccount(a)).toEqual({ kind: 'deleted', avatarKeys: [] })
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM blocks WHERE blocker_aci = $1 OR blocked_aci = $1',
      [a],
    )
    expect(rows[0]?.n).toBe(0)
    expect(await count('blocks', b, 'blocker_aci')).toBe(1)
    expect(await count('blocks', c, 'blocked_aci')).toBe(1)
  })

  it('MSGR-6.1 AC6: deleteAccount removes every group_members row and bumps each group\'s revision by one', async () => {
    const leaver = await registered('+15550400030')
    const other = await registered('+15550400031')
    const group = async (revision: number, members: [string, string][]): Promise<string> => {
      const id = randomUUID()
      await pool.query(
        `INSERT INTO groups (id, revision, state_ciphertext, perm_add_members, perm_send_messages, perm_edit_info, perm_pin_messages)
         VALUES ($1, $2, '\\x01', 'admins', 'members', 'members', 'admins')`,
        [id, revision],
      )
      for (const [aci, role] of members) {
        await pool.query('INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, $3)', [id, aci, role])
      }
      return id
    }
    const g1 = await group(4, [[other, 'admin'], [leaver, 'member']])
    const g2 = await group(9, [[leaver, 'admin'], [other, 'admin']])
    const untouched = await group(2, [[other, 'admin']])
    const revisions = async (): Promise<Record<string, number>> => {
      const { rows } = await pool.query<{ id: string, revision: number }>('SELECT id, revision FROM groups')
      return Object.fromEntries(rows.map((row) => [row.id, row.revision]))
    }

    expect(await store.deleteAccount(leaver)).toEqual({ kind: 'deleted', avatarKeys: [] })
    expect(await count('group_members', leaver)).toBe(0)
    expect(await revisions()).toEqual({ [g1]: 5, [g2]: 10, [untouched]: 2 })
    expect(await count('group_members', other)).toBe(3)
  })

  it('MSGR-6.1: deleteAccount deletes a group it leaves with no active member, pending joins included', async () => {
    const leaver = await registered('+15550400032')
    const joiner = await registered('+15550400033')
    const id = randomUUID()
    await pool.query(
      `INSERT INTO groups (id, state_ciphertext, perm_add_members, perm_send_messages, perm_edit_info, perm_pin_messages)
       VALUES ($1, '\\x01', 'admins', 'members', 'members', 'admins')`,
      [id],
    )
    await pool.query(`INSERT INTO group_members (group_id, aci, role) VALUES ($1, $2, 'admin'), ($1, $3, 'pending')`, [id, leaver, joiner])
    expect(await store.deleteAccount(leaver)).toEqual({ kind: 'deleted', avatarKeys: [] })
    expect(await count('groups', id, 'id')).toBe(0)
    expect(await count('group_members', joiner)).toBe(0)
  })

  it('MSGR-2.5: re-registration keeps the account\'s blocks, for its new primary device to sync', async () => {
    const a = await registered('+15550400027')
    const b = randomUUID()
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [a, b])
    expect(await registered('+15550400027')).toBe(a)
    expect(await count('blocks', a, 'blocker_aci')).toBe(1)
  })

  it('deleteAccount of an account that is already gone is not-found and changes nothing', async () => {
    const aci = await registered('+15550400023')
    expect(await store.deleteAccount(aci)).toEqual({ kind: 'deleted', avatarKeys: [] })
    expect(await store.deleteAccount(aci)).toEqual({ kind: 'not-found' })
    expect(await store.deleteAccount(randomUUID())).toEqual({ kind: 'not-found' })
  })

  it('MSGR-2.2-SERVER: deleteAccount erases the profile and unclaimed upload rows and returns every avatar key for the object-store delete', async () => {
    const aci = await registered('+15550400025')
    const other = await registered('+15550400026')
    const avatarKey = `avatars/${aci}/AAAAAAAAAAAAAAAAAAAAAA`
    const pendingKey = `avatars/${aci}/BBBBBBBBBBBBBBBBBBBBBB`
    const otherPending = `avatars/${other}/CCCCCCCCCCCCCCCCCCCCCC`
    await pool.query(
      `INSERT INTO profiles (aci, name_ciphertext, about_ciphertext, avatar_key) VALUES ($1, '\\x01', '\\x02', $2), ($3, '\\x03', '\\x04', NULL)`,
      [aci, avatarKey, other],
    )
    await pool.query('INSERT INTO avatar_uploads (avatar_key, aci) VALUES ($1, $2), ($3, $4)', [pendingKey, aci, otherPending, other])
    expect(await store.deleteAccount(aci)).toEqual({ kind: 'deleted', avatarKeys: [avatarKey, pendingKey] })
    // Each key's upload URL may still be live, so each gets a deferred
    // re-delete about 600 s out that survives the account cascade.
    const { rows: deferred } = await pool.query<{ avatar_key: string, secs: number }>(
      'SELECT avatar_key, round(extract(epoch FROM delete_after - now()))::int AS secs FROM avatar_deletions ORDER BY avatar_key',
    )
    expect(deferred.map((r) => r.avatar_key)).toEqual([avatarKey, pendingKey])
    for (const { secs } of deferred) {
      expect(secs).toBeGreaterThan(AVATAR_DELETION_DELAY_SECONDS - 30)
      expect(secs).toBeLessThanOrEqual(AVATAR_DELETION_DELAY_SECONDS)
    }
    expect(await count('profiles', aci)).toBe(0)
    expect(await count('avatar_uploads', aci)).toBe(0)
    expect(await count('avatar_uploads', other)).toBe(1)
    // Another account's profile stays; deleting it reports only its own unclaimed upload.
    expect(await count('profiles', other)).toBe(1)
    expect(await store.deleteAccount(other)).toEqual({ kind: 'deleted', avatarKeys: [otherPending] })
  })

  it('MSGR-5.1-SERVER: deleteAccount dissociates the account\'s attachments (uploader_aci NULL) but keeps them for recipients until expiry', async () => {
    const aci = await registered('+15550400027')
    const other = await registered('+15550400028')
    const mine = randomUUID()
    const theirs = randomUUID()
    await pool.query('INSERT INTO attachments (id, size, uploader_aci) VALUES ($1, 10, $2), ($3, 20, $4)', [mine, aci, theirs, other])
    expect(await store.deleteAccount(aci)).toEqual({ kind: 'deleted', avatarKeys: [] })
    const { rows } = await pool.query<{ id: string, size: number, uploader_aci: string | null }>('SELECT id, size, uploader_aci FROM attachments ORDER BY size')
    expect(rows).toEqual([
      { id: mine, size: 10, uploader_aci: null },
      { id: theirs, size: 20, uploader_aci: other },
    ])
  })

  it('two concurrent deletes of one account: exactly one deletes, the other is not-found', async () => {
    const aci = await registered('+15550400024')
    const results = await Promise.all([store.deleteAccount(aci), store.deleteAccount(aci)])
    expect(results.map((r) => r.kind).sort()).toEqual(['deleted', 'not-found'])
  })
})
