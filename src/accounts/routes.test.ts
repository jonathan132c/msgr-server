import { createHash } from 'node:crypto'
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE, installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { InMemoryObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { AccountStore, PRIMARY_DEVICE_ID } from './account-store.js'
import type { DeleteAccountResult, DeviceCheck } from './account-store.js'
import { registerAccountRoutes } from './routes.js'

const DB_SUITE = 'account routes and device auth (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const LOCK = '/v1/accounts/registration-lock'
const ME = '/v1/accounts/me'
const DISCOVERABILITY = '/v1/accounts/discoverability'
const PASSWORD = 'device-password-0123456789abcdef'
const UNKNOWN_ACI = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

/** Every authenticated account route (MSGR-1.4 and MSGR-2.10); AC4 runs against each one. */
const AUTHENTICATED_ROUTES: ReadonlyArray<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
  { method: 'PUT', url: LOCK, payload: { pin: '1234' } },
  { method: 'DELETE', url: LOCK },
  { method: 'DELETE', url: ME },
  { method: 'PUT', url: DISCOVERABILITY, payload: { byNumber: false } },
]

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock the test moves by hand, so a burst is "inside a minute" by construction rather than by luck. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('authenticated routes: wiring, auth and rate limit before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('registers the lock routes behind device auth when accounts deps are given (signal pin)', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    for (const route of AUTHENTICATED_ROUTES) {
      const res = await app.inject(route)
      expect(res.statusCode, `${route.method} ${route.url}`).toBe(401)
    }
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'DELETE', url: LOCK })).statusCode).toBe(404)
  })

  it('answers a malformed credential with the fixed 401 envelope', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'DELETE', url: LOCK, headers: { authorization: 'Basic bm9wZQ==' } })
    expect(res.statusCode).toBe(401)
    const body = res.json() as ErrorBody
    expect(body.error.code).toBe(UNAUTHORIZED_CODE)
    expect(body.error.message).toBe(UNAUTHORIZED_MESSAGE)
  })

  it('limits per IP before auth: with RATE_LIMIT_PER_MIN=3 the 4th request from one IP is 429, another IP is not', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '3' }), {
      logStream: new LogCapture(),
      accounts: { pool: idlePool, now: frozenClock() },
    })
    const from = (ip: string) => app?.inject({ method: 'DELETE', url: LOCK, headers: { 'x-forwarded-for': ip } })
    for (let i = 0; i < 3; i += 1) expect((await from('203.0.113.9'))?.statusCode).toBe(401)
    const limited = await from('203.0.113.9')
    expect(limited?.statusCode).toBe(429)
    const body = limited?.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBe(20)
    expect(limited?.headers['retry-after']).toBe('20')
    expect((await from('203.0.113.10'))?.statusCode).toBe(401)
  })

  it('rejects a query string on DELETE /v1/accounts/me with 400 before auth runs any password work', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    expect((await app.inject({ method: 'DELETE', url: `${ME}?confirm=1` })).statusCode).toBe(400)
  })

  it('rejects an unknown body key on PUT with 400', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: LOCK, payload: { pin: '1234', extra: true } })
    expect(res.statusCode).toBe(400)
  })

  it.each([
    ['a string', { byNumber: 'false' }],
    ['a number', { byNumber: 0 }],
    ['null', { byNumber: null }],
    ['a missing byNumber', {}],
    ['an unknown key', { byNumber: true, extra: true }],
  ])('rejects PUT /v1/accounts/discoverability with %s as 400 VALIDATION_FAILED', async (_what, payload) => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: DISCOVERABILITY, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})

describe('DELETE /v1/accounts/me event log (no database, stub store)', () => {
  const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

  /** Accepts device 1 of ACI with PASSWORD; the route under test is all that matters here. */
  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return aci === ACI && deviceId === PRIMARY_DEVICE_ID && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }

  /** A bare app with real device auth and the account routes over a deleteAccount that answers `result`. */
  function appDeleting(result: DeleteAccountResult, logs: LogCapture, deleteObject: (key: string) => Promise<void> = async () => undefined) {
    const deleted: string[] = []
    const objectsDeleted: string[] = []
    let closed!: (aci: string) => void
    const socketsClosed = new Promise<string>((resolve) => {
      closed = resolve
    })
    const built = Fastify({ logger: { level: 'info', stream: logs } })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerAccountRoutes(scope, {
        accounts: {
          setLock: async () => true,
          clearLock: async () => true,
          setDiscoverability: async () => true,
          deleteAccount: async (aci: string) => {
            deleted.push(aci)
            return result
          },
        },
        connections: { closeAccount: (aci: string) => closed(aci) },
        objects: {
          deleteObject: async (key: string) => {
            objectsDeleted.push(key)
            await deleteObject(key)
          },
        },
      })
    })
    return { app: built, deleted, objectsDeleted, socketsClosed }
  }

  const accountDeleted = (line: Record<string, unknown>) => line['msg'] === 'account deleted'

  it('MSGR-11.1: a delete that lost the concurrent-delete race (not-found) logs no "account deleted", still 204 and closes the sockets', async () => {
    const logs = new LogCapture()
    const harness = appDeleting({ kind: 'not-found' }, logs)
    app = harness.app
    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(ACI, PRIMARY_DEVICE_ID, PASSWORD) } })
    // The 204 proves the request reached deleteAccount (a 401 would also log nothing).
    expect(res.statusCode).toBe(204)
    expect(harness.deleted).toEqual([ACI])
    // Unchanged by the fix: the sockets are still closed after the response.
    expect(await harness.socketsClosed).toBe(ACI)
    // The info line is emitted synchronously before reply.send, so it would already be here.
    expect(logs.lines().filter(accountDeleted)).toEqual([])
  })

  it('MSGR-11.1: a delete that erased the account logs "account deleted" with the aci', async () => {
    const logs = new LogCapture()
    const harness = appDeleting({ kind: 'deleted', avatarKeys: [] }, logs)
    app = harness.app
    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(ACI, PRIMARY_DEVICE_ID, PASSWORD) } })
    expect(res.statusCode).toBe(204)
    const line = await logs.waitFor('account deleted', accountDeleted)
    expect(line['aci']).toBe(ACI)
    expect(await harness.socketsClosed).toBe(ACI)
    expect(logs.lines().filter(accountDeleted)).toHaveLength(1)
    // No avatar: the object store is not called.
    expect(harness.objectsDeleted).toEqual([])
  })

  const AVATAR = `avatars/${ACI}/AAAAAAAAAAAAAAAAAAAAAA`

  it('MSGR-2.2-SERVER: a delete whose profile had an avatar deletes that object before the 204', async () => {
    const harness = appDeleting({ kind: 'deleted', avatarKeys: [AVATAR] }, new LogCapture())
    app = harness.app
    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(ACI, PRIMARY_DEVICE_ID, PASSWORD) } })
    expect(res.statusCode).toBe(204)
    expect(harness.objectsDeleted).toEqual([AVATAR])
  })

  it('MSGR-2.2-SERVER: a failed object delete still answers 204 (the rows are gone) and logs the orphaned key', async () => {
    const logs = new LogCapture()
    const harness = appDeleting({ kind: 'deleted', avatarKeys: [AVATAR] }, logs, async () => {
      throw new Error('store down')
    })
    app = harness.app
    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(ACI, PRIMARY_DEVICE_ID, PASSWORD) } })
    expect(res.statusCode).toBe(204)
    const line = await logs.waitFor('avatar object delete failed', (l) => l['msg'] === 'avatar object delete failed')
    expect(line['avatarKey']).toBe(AVATAR)
  })

  it('MSGR-2.2-SERVER: the loser of a concurrent delete (not-found) deletes no object', async () => {
    const harness = appDeleting({ kind: 'not-found' }, new LogCapture())
    app = harness.app
    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(ACI, PRIMARY_DEVICE_ID, PASSWORD) } })
    expect(res.statusCode).toBe(204)
    expect(harness.objectsDeleted).toEqual([])
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_account_routes'
  let pool: Pool
  let store: AccountStore
  let objects: InMemoryObjectStore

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
    await pool.query('TRUNCATE registration_sessions, messages, accounts, avatar_deletions CASCADE')
    objects = new InMemoryObjectStore()
  })

  async function account(e164: string): Promise<string> {
    const result = await store.register({
      sessionId: await insertVerifiedSession(pool, e164),
      identityKey: Buffer.from([5, 1, 2, 3]),
      registrationId: 1,
      deviceName: 'test',
      devicePassword: PASSWORD,
    })
    if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
    return result.aci
  }

  async function lockState(aci: string): Promise<{ locked: boolean, stamped: boolean }> {
    const { rows } = await pool.query<{ locked: boolean, stamped: boolean }>(
      `SELECT registration_lock_hash IS NOT NULL AS locked, registration_lock_at IS NOT NULL AS stamped
       FROM accounts WHERE aci = $1`,
      [aci],
    )
    const row = rows[0]
    if (row === undefined) throw new Error(`no account ${aci}`)
    return row
  }

  it('PUT sets an Argon2id-hashed lock with its timestamp and DELETE clears both', async () => {
    const aci = await account('+15550600001')
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool } })
    const authorization = basic(aci, 1, PASSWORD)

    const put = await app.inject({ method: 'PUT', url: LOCK, payload: { pin: '2468' }, headers: { authorization } })
    expect(put.statusCode).toBe(204)
    expect(put.body).toBe('')
    expect(await lockState(aci)).toEqual({ locked: true, stamped: true })
    const { rows } = await pool.query<{ h: string }>('SELECT registration_lock_hash AS h FROM accounts WHERE aci = $1', [aci])
    expect(rows[0]?.h.startsWith('$argon2id$')).toBe(true)
    expect(rows[0]?.h).not.toContain('2468')

    const del = await app.inject({ method: 'DELETE', url: LOCK, headers: { authorization } })
    expect(del.statusCode).toBe(204)
    expect(await lockState(aci)).toEqual({ locked: false, stamped: false })
  })

  it('PUT /v1/accounts/discoverability persists byNumber on the caller\'s account only (MSGR-2.3-SERVER)', async () => {
    const aci = await account('+15550600002')
    const other = await account('+15550600003')
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool } })
    const authorization = basic(aci, 1, PASSWORD)
    const flag = async (who: string): Promise<boolean | undefined> => {
      const { rows } = await pool.query<{ d: boolean }>('SELECT discoverable_by_number AS d FROM accounts WHERE aci = $1', [who])
      return rows[0]?.d
    }
    expect(await flag(aci)).toBe(true)

    const off = await app.inject({ method: 'PUT', url: DISCOVERABILITY, payload: { byNumber: false }, headers: { authorization } })
    expect(off.statusCode).toBe(204)
    expect(off.body).toBe('')
    expect(await flag(aci)).toBe(false)
    expect(await flag(other)).toBe(true)

    const on = await app.inject({ method: 'PUT', url: DISCOVERABILITY, payload: { byNumber: true }, headers: { authorization } })
    expect(on.statusCode).toBe(204)
    expect(await flag(aci)).toBe(true)
  })

  it('AC4: a wrong password answers every authenticated route with a body identical to the unknown-account case', async () => {
    const aci = await account('+15550600002')
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool } })
    for (const route of AUTHENTICATED_ROUTES) {
      const wrong = await app.inject({ ...route, headers: { authorization: basic(aci, 1, 'not-the-password-000') } })
      const unknownAccount = await app.inject({ ...route, headers: { authorization: basic(UNKNOWN_ACI, 1, PASSWORD) } })
      const unknownDevice = await app.inject({ ...route, headers: { authorization: basic(aci, 3, PASSWORD) } })
      const label = `${route.method} ${route.url}`
      for (const res of [wrong, unknownAccount, unknownDevice]) expect(res.statusCode, label).toBe(401)

      const bodies = [wrong, unknownAccount, unknownDevice].map((res) => res.json() as ErrorBody)
      // requestId is the only field allowed to differ, and it must differ (it is per request).
      expect(new Set(bodies.map((b) => b.error.requestId)).size, label).toBe(3)
      const stripped = bodies.map((b) => ({ ...b, error: { ...b.error, requestId: '' } }))
      expect(stripped[0], label).toEqual(stripped[1])
      expect(stripped[0], label).toEqual(stripped[2])
      // Headers carry no hint either.
      expect(wrong.headers['www-authenticate'], label).toBe(unknownAccount.headers['www-authenticate'])
      expect(wrong.headers['content-length'], label).toBe(unknownAccount.headers['content-length'])
    }
    // Nothing was changed by the refused requests.
    expect(await lockState(aci)).toEqual({ locked: false, stamped: false })
  })

  it('AC5: with RATE_LIMIT_PER_MIN=600, the 601st authenticated request from one device inside a minute is 429', async () => {
    const aci = await account('+15550600003')
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '600' }), {
      logStream: new LogCapture(),
      logLevel: 'warn',
      accounts: { pool, now: frozenClock() },
    })
    const authorization = basic(aci, 1, PASSWORD)
    // A distinct IP per request, so this pins the PER-ACCOUNT bucket, not the per-IP one.
    const send = (i: number) =>
      app?.inject({ method: 'DELETE', url: LOCK, headers: { authorization, 'x-forwarded-for': `10.0.${Math.floor(i / 250)}.${i % 250}` } })
    for (let i = 0; i < 600; i += 1) {
      const res = await send(i)
      if (res?.statusCode !== 204) throw new Error(`request ${i + 1} answered ${res?.statusCode}`)
    }
    const res601 = await send(600)
    expect(res601?.statusCode).toBe(429)
    const body = res601?.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBeGreaterThanOrEqual(1)
    expect(res601?.headers['retry-after']).toBe(String(body.retryAfter))

    // Another account is unaffected: the bucket is per account.
    const other = await account('+15550600004')
    const res = await app.inject({ method: 'DELETE', url: LOCK, headers: { authorization: basic(other, 1, PASSWORD), 'x-forwarded-for': '10.9.9.9' } })
    expect(res.statusCode).toBe(204)
  })

  it('touches last_seen_at on an authenticated request once the minute has passed', async () => {
    const aci = await account('+15550600005')
    await pool.query(`UPDATE devices SET last_seen_at = now() - interval '10 minutes' WHERE aci = $1`, [aci])
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool } })
    expect((await app.inject({ method: 'DELETE', url: LOCK, headers: { authorization: basic(aci, 1, PASSWORD) } })).statusCode).toBe(204)
    const { rows } = await pool.query<{ fresh: boolean }>(
      `SELECT last_seen_at > now() - interval '1 minute' AS fresh FROM devices WHERE aci = $1`,
      [aci],
    )
    expect(rows[0]?.fresh).toBe(true)
  })

  /** Every table holding a per-account row, with the column naming the account. */
  const ACCOUNT_TABLES: ReadonlyArray<readonly [string, string]> = [
    ['accounts', 'aci'],
    ['devices', 'aci'],
    ['identity_keys', 'aci'],
    ['signed_prekeys', 'aci'],
    ['pq_last_resort_prekeys', 'aci'],
    ['one_time_prekeys', 'aci'],
    ['pq_one_time_prekeys', 'aci'],
    ['messages', 'destination_aci'],
    ['push_tokens', 'aci'],
    ['username_reservations', 'aci'],
    ['profiles', 'aci'],
  ]

  async function rowCounts(aci: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {}
    for (const [table, column] of ACCOUNT_TABLES) {
      const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${column} = $1`, [aci])
      counts[table] = rows[0]?.n ?? 0
    }
    return counts
  }

  /**
   * The AC1 account: device 1 (registered) and device 2, a key of every prekey
   * kind on both, 10 queued envelopes, a push token, a confirmed username and a
   * pending reservation, and (MSGR-2.2-SERVER) a profile whose avatar object
   * was uploaded to `objects`. Returns the username's lookup path.
   */
  async function fullyPopulated(aci: string): Promise<string> {
    const passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
    await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, $2, 2)', [aci, passwordHash])
    for (const deviceId of [1, 2]) {
      await pool.query(`INSERT INTO signed_prekeys (aci, device_id, key_id, public_key, signature) VALUES ($1, $2, 1, '\\x01', '\\x01')`, [aci, deviceId])
      await pool.query(`INSERT INTO pq_last_resort_prekeys (aci, device_id, key_id, public_key, signature) VALUES ($1, $2, 1, '\\x01', '\\x01')`, [aci, deviceId])
      await pool.query(`INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, $2, 1, '\\x01')`, [aci, deviceId])
      await pool.query(`INSERT INTO pq_one_time_prekeys (aci, device_id, key_id, public_key, signature) VALUES ($1, $2, 1, '\\x01', '\\x01')`, [aci, deviceId])
    }
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
       SELECT gen_random_uuid(), $1, 1 + i % 2, 1, '\\x00', now() + interval '1 day' FROM generate_series(1, 10) AS i`,
      [aci],
    )
    const authorization = basic(aci, 1, PASSWORD)
    const push = await app?.inject({ method: 'PUT', url: '/v1/accounts/push', payload: { platform: 'fcm', token: 'fcm-token-for-deletion' }, headers: { authorization } })
    expect(push?.statusCode).toBe(204)
    const reserved = await app?.inject({ method: 'PUT', url: '/v1/accounts/username/reserve', payload: { nickname: 'leaver' }, headers: { authorization } })
    expect(reserved?.statusCode).toBe(200)
    const { username, reservationToken } = reserved?.json() as { username: string, reservationToken: string }
    const confirmed = await app?.inject({ method: 'PUT', url: '/v1/accounts/username/confirm', payload: { reservationToken }, headers: { authorization } })
    expect(confirmed?.statusCode).toBe(204)
    // A second reserve leaves a pending reservation row beside the confirmed username.
    expect((await app?.inject({ method: 'PUT', url: '/v1/accounts/username/reserve', payload: { nickname: 'leaving' }, headers: { authorization } }))?.statusCode).toBe(200)
    const avatar = Buffer.from('encrypted-avatar-bytes')
    const upload = await app?.inject({ method: 'POST', url: '/v1/profile/avatar/upload-url', payload: { contentLength: avatar.length }, headers: { authorization } })
    expect(upload?.statusCode).toBe(200)
    const { avatarKey, uploadUrl } = upload?.json() as { avatarKey: string, uploadUrl: string }
    expect(objects.putViaUploadUrl(uploadUrl, avatar)).toBe('stored')
    const profile = await app?.inject({
      method: 'PUT',
      url: '/v1/profile',
      // flagsCiphertext (MSGR-33.2-SERVER): 61 sealed bytes, the real blob size.
      payload: { nameCiphertext: 'bmFtZQ==', aboutCiphertext: 'YWJvdXQ=', avatarKey, flagsCiphertext: Buffer.alloc(61, 3).toString('base64') },
      headers: { authorization },
    })
    expect(profile?.statusCode).toBe(204)
    // The setup holds a stored flag, so the cascade below erases real flags, not an empty column.
    const { rows: flagged } = await pool.query('SELECT 1 FROM profiles WHERE aci = $1 AND flags_ciphertext IS NOT NULL', [aci])
    expect(flagged).toHaveLength(1)
    expect(objects.keys()).toEqual([avatarKey])
    return `/v1/accounts/username/${createHash('sha256').update(username).digest('hex')}`
  }

  it('MSGR-2.10 AC1 / MSGR-2.2-SERVER AC5: device 1 deleting the account erases every row of it (profile included), its avatar object, and its username hash looks up 404', async () => {
    const aci = await account('+15550600010')
    const caller = await account('+15550600011')
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture, accounts: { pool }, objectStore: objects })
    const lookupPath = await fullyPopulated(aci)
    expect(await rowCounts(aci)).toEqual({
      accounts: 1,
      devices: 2,
      identity_keys: 1,
      signed_prekeys: 2,
      pq_last_resort_prekeys: 2,
      one_time_prekeys: 2,
      pq_one_time_prekeys: 2,
      messages: 10,
      push_tokens: 1,
      username_reservations: 1,
      profiles: 1,
    })
    expect((await app.inject({ method: 'GET', url: lookupPath, headers: { authorization: basic(caller, 1, PASSWORD) } })).statusCode).toBe(200)

    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')
    expect(Object.values(await rowCounts(aci)).every((n) => n === 0), JSON.stringify(await rowCounts(aci))).toBe(true)
    // MSGR-33.2-SERVER AC3: the profile row, flags included, is gone.
    expect((await pool.query('SELECT 1 FROM profiles WHERE aci = $1', [aci])).rows).toEqual([])
    // The avatar object went with the profile row (deleted before the 204).
    expect(objects.keys()).toEqual([])

    const lookup = await app.inject({ method: 'GET', url: lookupPath, headers: { authorization: basic(caller, 1, PASSWORD) } })
    expect(lookup.statusCode).toBe(404)
    expect((lookup.json() as ErrorBody).error.code).toBe('NOT_FOUND')
    // The other account is untouched.
    expect((await rowCounts(caller))['accounts']).toBe(1)
    // The event and the aci are logged; the number never is.
    const line = capture.lines().find((l) => l['msg'] === 'account deleted')
    expect(line?.['aci']).toBe(aci)
    expect(capture.raw.join('\n')).not.toContain('5550600010')
    // The deleted credential no longer authenticates.
    expect((await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(aci, 1, PASSWORD) } })).statusCode).toBe(401)
  })

  it('MSGR-2.2-SERVER: an avatar object re-uploaded through a still-live URL after account deletion is deleted again once the URL is dead', async () => {
    const aci = await account('+15550600013')
    const other = await account('+15550600014')
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: objects })
    const authorization = basic(aci, 1, PASSWORD)
    const issue = async (who: string, bytes: Buffer): Promise<{ avatarKey: string, uploadUrl: string }> => {
      const res = await app?.inject({ method: 'POST', url: '/v1/profile/avatar/upload-url', payload: { contentLength: bytes.length }, headers: { authorization: basic(who, 1, PASSWORD) } })
      expect(res?.statusCode).toBe(200)
      return res?.json() as { avatarKey: string, uploadUrl: string }
    }
    const avatar = Buffer.from('encrypted-avatar-bytes')
    const claimed = await issue(aci, avatar)
    expect(objects.putViaUploadUrl(claimed.uploadUrl, avatar)).toBe('stored')
    const profile = await app.inject({ method: 'PUT', url: '/v1/profile', payload: { nameCiphertext: 'bmFtZQ==', aboutCiphertext: 'YWJvdXQ=', avatarKey: claimed.avatarKey }, headers: { authorization } })
    expect(profile.statusCode).toBe(204)
    const pending = await issue(aci, avatar)
    expect(objects.putViaUploadUrl(pending.uploadUrl, avatar)).toBe('stored')

    expect((await app.inject({ method: 'DELETE', url: ME, headers: { authorization } })).statusCode).toBe(204)
    expect(objects.keys()).toEqual([])
    // Both URLs are still valid: the objects come back with no row left to track them.
    for (const { uploadUrl } of [claimed, pending]) expect(objects.putViaUploadUrl(uploadUrl, avatar)).toBe('stored')
    expect(objects.keys()).toHaveLength(2)

    await pool.query(`UPDATE avatar_deletions SET delete_after = now() - interval '1 second'`)
    // Any account's upload-url call runs the deferred re-deletes.
    await issue(other, avatar)
    expect(objects.keys()).toEqual([])
    const { rows } = await pool.query('SELECT 1 FROM avatar_deletions')
    expect(rows).toEqual([])
  })

  it('MSGR-2.10 AC3: device 2 calling DELETE /v1/accounts/me is 403 and nothing is deleted', async () => {
    const aci = await account('+15550600012')
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: objects })
    await fullyPopulated(aci)
    const before = await rowCounts(aci)
    const { rows: usernameBefore } = await pool.query('SELECT username, username_hash FROM accounts WHERE aci = $1', [aci])

    const res = await app.inject({ method: 'DELETE', url: ME, headers: { authorization: basic(aci, 2, PASSWORD) } })
    expect(res.statusCode).toBe(403)
    const body = res.json() as ErrorBody
    expect(body.error.code).toBe('FORBIDDEN')
    expect(typeof body.error.requestId).toBe('string')
    expect(await rowCounts(aci)).toEqual(before)
    const { rows: usernameAfter } = await pool.query('SELECT username, username_hash FROM accounts WHERE aci = $1', [aci])
    expect(usernameAfter).toEqual(usernameBefore)
    expect(objects.keys()).toHaveLength(1)
  })
})
