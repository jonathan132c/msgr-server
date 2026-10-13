import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { LogPushSender, fcmWakeMessage } from './push-sender.js'
import { MAX_PUSH_TOKEN_LENGTH } from './routes.js'
import { PushTokenStore } from './token-store.js'

const DB_SUITE = 'push token routes and wake on new mail (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PUSH = '/v1/accounts/push'
const PASSWORD = 'device-password-0123456789abcdef'
const APNS_TOKEN = '0f'.repeat(32)
const VOIP_TOKEN = 'e1'.repeat(32)
const FCM_TOKEN = 'dGVzdC1mY20tdG9rZW4:APA91b_secret-ish-token.0123'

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

describe('push token routes: wiring, auth and schema before any database work (no database)', () => {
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

  it('registers PUT and DELETE /v1/accounts/push behind device auth', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'fcm', token: FCM_TOKEN } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: PUSH })).statusCode).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'DELETE', url: PUSH })).statusCode).toBe(404)
  })

  it.each([
    ['an unknown platform', { platform: 'gcm', token: FCM_TOKEN }],
    ['a missing platform', { token: FCM_TOKEN }],
    ['a missing token', { platform: 'fcm' }],
    ['an empty token', { platform: 'fcm', token: '' }],
    ['a non-string token', { platform: 'fcm', token: 42 }],
    ['an over-long token', { platform: 'fcm', token: 'a'.repeat(MAX_PUSH_TOKEN_LENGTH + 1) }],
    ['a token with a path separator', { platform: 'fcm', token: 'abc/def' }],
    ['a non-hex APNs token', { platform: 'apns', token: 'z'.repeat(64) }],
    ['a short APNs token', { platform: 'apns', token: 'ab'.repeat(8) }],
    ['a non-hex apns-voip token (MSGR-8.1)', { platform: 'apns-voip', token: FCM_TOKEN }],
    ['a short apns-voip token (MSGR-8.1)', { platform: 'apns-voip', token: 'ab'.repeat(8) }],
    ['a client-chosen device id', { platform: 'fcm', token: FCM_TOKEN, deviceId: 2 }],
    ['an aci in the body', { platform: 'fcm', token: FCM_TOKEN, aci: randomUUID() }],
  ])('rejects %s with 400 before auth', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url: PUSH, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('accepts a hex APNs token and an FCM token past validation (401, not 400)', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'apns', token: APNS_TOKEN } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'fcm', token: FCM_TOKEN } })).statusCode).toBe(401)
    expect((await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'apns-voip', token: VOIP_TOKEN } })).statusCode).toBe(401)
  })

  it('rejects any query string with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'DELETE', url: `${PUSH}?x=1` })).statusCode).toBe(400)
  })

  it('redacts a token field from every log line', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    app.log.warn({ token: FCM_TOKEN, body: { token: FCM_TOKEN } }, 'redaction probe')
    const line = await capture.waitFor('redaction probe', (l) => l['msg'] === 'redaction probe')
    expect(line['token']).toBe('[Redacted]')
    expect(capture.raw.join('\n')).not.toContain(FCM_TOKEN)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_push_routes'
  let pool: Pool
  let passwordHash: string
  let tokens: PushTokenStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    tokens = new PushTokenStore(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  async function account(devices: Record<number, number>): Promise<string> {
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
    capture: LogCapture,
    fcm = new LogPushSender('fcm'),
    apns = new LogPushSender('apns'),
    metrics = new MetricsRegistry(),
    apnsVoip = new LogPushSender('apns-voip'),
  ): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      accounts: { pool, now: frozenClock() },
      metrics,
      push: { senders: { apns, fcm, 'apns-voip': apnsVoip } },
    })
  }

  it('PUT stores the calling device\'s token, a second PUT replaces it, and DELETE removes it', async () => {
    const aci = await account({ 1: 11, 2: 12 })
    const capture = new LogCapture()
    app = appWith(capture)
    const authorization = basic(aci, 2, PASSWORD)

    const put = await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'fcm', token: FCM_TOKEN }, headers: { authorization } })
    expect(put.statusCode).toBe(204)
    expect(put.body).toBe('')
    expect(await tokens.get(aci, 2)).toEqual({ platform: 'fcm', token: FCM_TOKEN })
    expect(await tokens.get(aci, 1)).toBeUndefined()

    const replace = await app.inject({ method: 'PUT', url: PUSH, payload: { platform: 'apns', token: APNS_TOKEN }, headers: { authorization } })
    expect(replace.statusCode).toBe(204)
    expect(await tokens.get(aci, 2)).toEqual({ platform: 'apns', token: APNS_TOKEN })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM push_tokens WHERE aci = $1', [aci])
    expect(rows[0]?.n).toBe(1)

    const del = await app.inject({ method: 'DELETE', url: PUSH, headers: { authorization } })
    expect(del.statusCode).toBe(204)
    expect(await tokens.get(aci, 2)).toBeUndefined()
    // Idempotent: nothing to delete is still 204.
    expect((await app.inject({ method: 'DELETE', url: PUSH, headers: { authorization } })).statusCode).toBe(204)
    await app.close()
    expect(capture.raw.join('\n')).not.toContain(FCM_TOKEN)
    expect(capture.raw.join('\n')).not.toContain(APNS_TOKEN)
  })

  it('a stored envelope wakes an offline FCM device exactly once with a data-only {wake} and counts it on /metrics (AC1, end to end)', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 21 })
    const fcm = new LogPushSender('fcm')
    const metrics = new MetricsRegistry()
    const capture = new LogCapture()
    app = appWith(capture, fcm, new LogPushSender('apns'), metrics)
    const register = await app.inject({
      method: 'PUT',
      url: PUSH,
      payload: { platform: 'fcm', token: FCM_TOKEN },
      headers: { authorization: basic(recipient, 1, PASSWORD) },
    })
    expect(register.statusCode).toBe(204)

    const send = await app.inject({
      method: 'PUT',
      url: `/v1/messages/${recipient}`,
      payload: {
        timestamp: 1_700_000_000_123,
        messages: [{ destinationDeviceId: 1, destinationRegistrationId: 21, type: 'ciphertext', content: randomBytes(64).toString('base64') }],
      },
      headers: { authorization: basic(sender, 1, PASSWORD) },
    })
    expect(send.statusCode).toBe(200)
    // onClose waits for in-flight wakes: the wake's own completion signal, not a sleep.
    await app.close()
    expect(fcm.wakes).toEqual([{ platform: 'fcm', payload: { wake: '1' } }])
    expect(metrics.render()).toContain('msgr_push_attempts_total 1\n')
    expect(metrics.render()).toContain('msgr_push_failures_total 0\n')
    expect(capture.raw.join('\n')).not.toContain(FCM_TOKEN)
  })

  // MSGR-8.1-SERVER AC2, end to end: PUT /v1/accounts/push -> PUT /v1/messages -> the log push senders.
  describe('call-offer wakes (MSGR-8.1)', () => {
    async function register(target: FastifyInstance, aci: string, platform: string, token: string): Promise<void> {
      const res = await target.inject({ method: 'PUT', url: PUSH, payload: { platform, token }, headers: { authorization: basic(aci, 1, PASSWORD) } })
      expect(res.statusCode).toBe(204)
    }

    async function sendCall(target: FastifyInstance, from: string, to: string, registrationId: number, extra: Record<string, unknown>): Promise<number> {
      const res = await target.inject({
        method: 'PUT',
        url: `/v1/messages/${to}`,
        payload: {
          timestamp: 1_700_000_000_123,
          messages: [{ destinationDeviceId: 1, destinationRegistrationId: registrationId, type: 'call', content: randomBytes(64).toString('base64'), ...extra }],
        },
        headers: { authorization: basic(from, 1, PASSWORD) },
      })
      return res.statusCode
    }

    it('stores an apns-voip token beside the regular one: both PUTs keep two rows, and DELETE removes both', async () => {
      const aci = await account({ 1: 31 })
      app = appWith(new LogCapture())
      await register(app, aci, 'apns', APNS_TOKEN)
      await register(app, aci, 'apns-voip', VOIP_TOKEN)
      expect(await tokens.get(aci, 1)).toEqual({ platform: 'apns', token: APNS_TOKEN })
      expect(await tokens.get(aci, 1, 'voip')).toEqual({ platform: 'apns-voip', token: VOIP_TOKEN })
      const del = await app.inject({ method: 'DELETE', url: PUSH, headers: { authorization: basic(aci, 1, PASSWORD) } })
      expect(del.statusCode).toBe(204)
      const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM push_tokens WHERE aci = $1', [aci])
      expect(rows[0]?.n).toBe(0)
    })

    it('an offer envelope to an offline device with an apns-voip token sends one content-free VoIP push and no background wake (AC2)', async () => {
      const sender = await account({ 1: 1 })
      const recipient = await account({ 1: 41 })
      const apns = new LogPushSender('apns')
      const voip = new LogPushSender('apns-voip')
      const capture = new LogCapture()
      app = appWith(capture, new LogPushSender('fcm'), apns, new MetricsRegistry(), voip)
      await register(app, recipient, 'apns', APNS_TOKEN)
      await register(app, recipient, 'apns-voip', VOIP_TOKEN)
      expect(await sendCall(app, sender, recipient, 41, { callOffer: true })).toBe(200)
      // close() waits for in-flight wakes: the wake's own completion signal, not a sleep.
      await app.close()
      app = undefined
      expect(voip.wakes).toEqual([{ platform: 'apns-voip', payload: { aps: {} } }])
      expect(apns.wakes).toEqual([])
      expect(capture.raw.join('\n')).not.toContain(VOIP_TOKEN)
    })

    it('an answer envelope (type call, no callOffer) to the same device sends the ordinary background wake only (AC2)', async () => {
      const sender = await account({ 1: 1 })
      const recipient = await account({ 1: 42 })
      const apns = new LogPushSender('apns')
      const voip = new LogPushSender('apns-voip')
      app = appWith(new LogCapture(), new LogPushSender('fcm'), apns, new MetricsRegistry(), voip)
      await register(app, recipient, 'apns', APNS_TOKEN)
      await register(app, recipient, 'apns-voip', VOIP_TOKEN)
      expect(await sendCall(app, sender, recipient, 42, {})).toBe(200)
      await app.close()
      app = undefined
      expect(apns.wakes).toEqual([{ platform: 'apns', payload: { aps: { 'content-available': 1 } } }])
      expect(voip.wakes).toEqual([])
    })

    it('callOffer: false is an ordinary wake too', async () => {
      const sender = await account({ 1: 1 })
      const recipient = await account({ 1: 44 })
      const apns = new LogPushSender('apns')
      const voip = new LogPushSender('apns-voip')
      app = appWith(new LogCapture(), new LogPushSender('fcm'), apns, new MetricsRegistry(), voip)
      await register(app, recipient, 'apns', APNS_TOKEN)
      await register(app, recipient, 'apns-voip', VOIP_TOKEN)
      expect(await sendCall(app, sender, recipient, 44, { callOffer: false })).toBe(200)
      await app.close()
      app = undefined
      expect(apns.wakes).toHaveLength(1)
      expect(voip.wakes).toEqual([])
    })

    it('an offer envelope to an offline FCM device sends one high-priority data-only wake (AC2)', async () => {
      const sender = await account({ 1: 1 })
      const recipient = await account({ 1: 43 })
      const fcm = new LogPushSender('fcm')
      const voip = new LogPushSender('apns-voip')
      app = appWith(new LogCapture(), fcm, new LogPushSender('apns'), new MetricsRegistry(), voip)
      await register(app, recipient, 'fcm', FCM_TOKEN)
      expect(await sendCall(app, sender, recipient, 43, { callOffer: true })).toBe(200)
      await app.close()
      app = undefined
      expect(fcm.wakes).toEqual([{ platform: 'fcm', payload: { wake: '1' } }])
      expect(voip.wakes).toEqual([])
      const message = fcmWakeMessage(FCM_TOKEN).message
      expect(message.android.priority).toBe('high')
      expect(message).not.toHaveProperty('notification')
    })
  })
})
