import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { LogPushSender } from '../push/push-sender.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { MAX_BLOCKS } from './block-store.js'

const DB_SUITE = 'block routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const BLOCKS = '/v1/accounts/blocks'
const PASSWORD = 'device-password-0123456789abcdef'
const FCM_TOKEN = 'dGVzdC1mY20tdG9rZW4:APA91b_block-test-token.0123'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that never moves, so every request below is "inside one minute" by construction. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('block routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers PUT, DELETE /v1/accounts/blocks/:aci and GET /v1/accounts/blocks behind device auth', async () => {
    app = withIdlePool()
    const aci = randomUUID()
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${aci}` })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `${BLOCKS}/${aci}` })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: BLOCKS })).statusCode).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: BLOCKS })).statusCode).toBe(404)
  })

  it.each([
    ['PUT', 'a non-uuid aci', `${BLOCKS}/not-an-aci`],
    ['DELETE', 'a non-uuid aci', `${BLOCKS}/${randomUUID()}x`],
    ['PUT', 'a query string', `${BLOCKS}/${randomUUID()}?x=1`],
    ['DELETE', 'a query string', `${BLOCKS}/${randomUUID()}?x=1`],
    ['GET', 'a query string', `${BLOCKS}?blocker=${randomUUID()}`],
  ] as const)('%s rejects %s with 400 before auth', async (method, _what, url) => {
    app = withIdlePool()
    const res = await app.inject({ method, url })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('accepts an upper-case aci past validation (401, not 400)', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${randomUUID().toUpperCase()}` })).statusCode).toBe(401)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_block_routes'
  let pool: Pool
  let passwordHash: string

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account whose devices (id -> registrationId) are written directly. Every device shares PASSWORD. */
  async function account(devices: Record<number, number> = { 1: 1 }): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const [deviceId, registrationId] of Object.entries(devices)) {
      await pool.query(
        'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, $3, $4)',
        [aci, Number(deviceId), passwordHash, registrationId],
      )
    }
    return aci
  }

  function appWith(
    capture = new LogCapture(),
    fcm = new LogPushSender('fcm'),
    apnsVoip = new LogPushSender('apns-voip'),
    apns = new LogPushSender('apns'),
  ): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      accounts: { pool, now: frozenClock() },
      push: { senders: { apns, fcm, 'apns-voip': apnsVoip } },
    })
  }

  function as(aci: string, deviceId = 1): { authorization: string } {
    return { authorization: basic(aci, deviceId, PASSWORD) }
  }

  async function list(target: FastifyInstance, aci: string, deviceId = 1): Promise<string[]> {
    const res = await target.inject({ method: 'GET', url: BLOCKS, headers: as(aci, deviceId) })
    expect(res.statusCode).toBe(200)
    return (res.json() as { blocks: string[] }).blocks
  }

  it('MSGR-2.5 AC3: a block list of 10 entries is returned whole by GET, lowercased, and scoped to the caller', async () => {
    const capture = new LogCapture()
    app = appWith(capture)
    const b = await account({ 1: 1, 2: 2 })
    const other = await account()
    // A mix of live accounts and acis no account holds, some sent upper-case.
    const targets = [
      ...(await Promise.all([account(), account(), account()])),
      ...Array.from({ length: 7 }, () => randomUUID()),
    ]
    for (const [i, target] of targets.entries()) {
      const put = await app.inject({ method: 'PUT', url: `${BLOCKS}/${i % 2 === 0 ? target.toUpperCase() : target}`, headers: as(b) })
      expect(put.statusCode).toBe(204)
      expect(put.body).toBe('')
    }
    // Blocking again is idempotent: still 10, not 11.
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${targets[0] ?? ''}`, headers: as(b) })).statusCode).toBe(204)
    await app.inject({ method: 'PUT', url: `${BLOCKS}/${randomUUID()}`, headers: as(other) })

    const listed = await list(app, b)
    expect(listed).toHaveLength(10)
    expect([...listed].sort()).toEqual([...targets].sort())
    // A linked device of the same account syncs the same list.
    expect(await list(app, b, 2)).toEqual(listed)
    expect(await list(app, other)).toHaveLength(1)
    // Who blocks whom is social-graph metadata: no target aci reaches a log line.
    const logs = capture.raw.join('\n').toLowerCase()
    for (const target of targets) expect(logs).not.toContain(target)
  })

  it('DELETE unblocks, idempotently, and only the named aci', async () => {
    app = appWith()
    const b = await account()
    const [x, y] = [randomUUID(), randomUUID()]
    await app.inject({ method: 'PUT', url: `${BLOCKS}/${x}`, headers: as(b) })
    await app.inject({ method: 'PUT', url: `${BLOCKS}/${y}`, headers: as(b) })
    const del = await app.inject({ method: 'DELETE', url: `${BLOCKS}/${x.toUpperCase()}`, headers: as(b) })
    expect(del.statusCode).toBe(204)
    expect(del.body).toBe('')
    expect((await app.inject({ method: 'DELETE', url: `${BLOCKS}/${x}`, headers: as(b) })).statusCode).toBe(204)
    expect((await app.inject({ method: 'DELETE', url: `${BLOCKS}/${randomUUID()}`, headers: as(b) })).statusCode).toBe(204)
    expect(await list(app, b)).toEqual([y])
  })

  it('GET answers an empty list for an account that blocks no one', async () => {
    app = appWith()
    expect(await list(app, await account())).toEqual([])
  })

  it('refuses a self-block with 400 and stores nothing', async () => {
    app = appWith()
    const b = await account()
    const res = await app.inject({ method: 'PUT', url: `${BLOCKS}/${b.toUpperCase()}`, headers: as(b) })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
    expect(await list(app, b)).toEqual([])
  })

  it(`answers 409 BLOCK_LIMIT_REACHED for a new block past ${MAX_BLOCKS}, but 204 for one already held`, async () => {
    app = appWith()
    const b = await account()
    await pool.query(
      'INSERT INTO blocks (blocker_aci, blocked_aci) SELECT $1, gen_random_uuid() FROM generate_series(1, $2)',
      [b, MAX_BLOCKS],
    )
    const res = await app.inject({ method: 'PUT', url: `${BLOCKS}/${randomUUID()}`, headers: as(b) })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('BLOCK_LIMIT_REACHED')
    const held = (await list(app, b))[0] ?? ''
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${held}`, headers: as(b) })).statusCode).toBe(204)
    expect(await list(app, b)).toHaveLength(MAX_BLOCKS)
  })

  it('answers 401 with a wrong password and changes nothing', async () => {
    app = appWith()
    const b = await account()
    const res = await app.inject({ method: 'PUT', url: `${BLOCKS}/${randomUUID()}`, headers: { authorization: basic(b, 1, 'wrong-password') } })
    expect(res.statusCode).toBe(401)
    expect(await list(app, b)).toEqual([])
  })

  it('MSGR-2.5 AC1 (end to end): a blocked sender\'s batch to an offline FCM device is 200, stores nothing and sends no push', async () => {
    const fcm = new LogPushSender('fcm')
    app = appWith(new LogCapture(), fcm)
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    const register = await app.inject({ method: 'PUT', url: '/v1/accounts/push', payload: { platform: 'fcm', token: FCM_TOKEN }, headers: as(b) })
    expect(register.statusCode).toBe(204)
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${a}`, headers: as(b) })).statusCode).toBe(204)

    const send = await app.inject({
      method: 'PUT',
      url: `/v1/messages/${b}`,
      payload: {
        timestamp: 1_700_000_000_123,
        messages: [{ destinationDeviceId: 1, destinationRegistrationId: 21, type: 'ciphertext', content: randomBytes(64).toString('base64') }],
      },
      headers: as(a),
    })
    expect(send.statusCode).toBe(200)
    expect(send.json()).toEqual({})
    // close() waits for in-flight wakes: the wake path's own completion signal, not a sleep.
    await app.close()
    app = undefined
    expect(fcm.wakes).toEqual([])
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE destination_aci = $1', [b])
    expect(rows[0]?.n).toBe(0)
  })

  it('MSGR-8.1: a blocked sender\'s call offer is 200 and sends no VoIP push and no ordinary wake', async () => {
    const apnsVoip = new LogPushSender('apns-voip')
    const apns = new LogPushSender('apns')
    app = appWith(new LogCapture(), new LogPushSender('fcm'), apnsVoip, apns)
    const a = await account({ 1: 11 })
    const b = await account({ 1: 21 })
    for (const platform of ['apns', 'apns-voip']) {
      const register = await app.inject({ method: 'PUT', url: '/v1/accounts/push', payload: { platform, token: 'cd'.repeat(32) }, headers: as(b) })
      expect(register.statusCode).toBe(204)
    }
    expect((await app.inject({ method: 'PUT', url: `${BLOCKS}/${a}`, headers: as(b) })).statusCode).toBe(204)

    const send = await app.inject({
      method: 'PUT',
      url: `/v1/messages/${b}`,
      payload: {
        timestamp: 1_700_000_000_123,
        messages: [{ destinationDeviceId: 1, destinationRegistrationId: 21, type: 'call', callOffer: true, content: randomBytes(64).toString('base64') }],
      },
      headers: as(a),
    })
    expect(send.statusCode).toBe(200)
    expect(send.json()).toEqual({})
    await app.close()
    app = undefined
    expect(apnsVoip.wakes).toEqual([])
    expect(apns.wakes).toEqual([])
  })
})
