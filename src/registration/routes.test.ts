import { randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { verifyCode } from '../crypto/code-hash.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { LOG_SENDER_MESSAGE, VerificationSendError } from './verification-sender.js'
import type { VerificationSenderPort } from './verification-sender.js'

const DB_SUITE = 'registration routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)
const ACCOUNT_DB_SUITE = 'POST /v1/registration (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(ACCOUNT_DB_SUITE)

const config = testConfig()
const SESSION = '/v1/registration/session'
const REGISTER = '/v1/registration'
const IDENTITY_KEY = Buffer.from([5, ...Array.from({ length: 32 }, (_, i) => i)]).toString('base64')
const DEVICE_PASSWORD = 'pZ3x9QkL0aV7mN2bR5tY8wE1cU4iO6sD-_abcdefgh'

/** A valid POST /v1/registration body for a session, optionally overridden. */
function registerBody(sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sessionId,
    identityKey: IDENTITY_KEY,
    registrationId: 4321,
    device: { name: 'Pixel 8', password: DEVICE_PASSWORD },
    ...extra,
  }
}
const UNKNOWN_ID = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

/** Records every send; optionally fails. */
class RecordingSender implements VerificationSenderPort {
  readonly sent: Array<{ e164: string, code: string }> = []
  fail = false

  async send(e164: string, code: string): Promise<void> {
    this.sent.push({ e164, code })
    if (this.fail) throw new VerificationSendError(503)
  }

  lastCode(): string {
    const last = this.sent.at(-1)
    if (last === undefined) throw new Error('no code was sent')
    return last.code
  }
}

/** A clock that never moves, so a burst is "inside a minute" by construction rather than by luck. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('registration routes: wiring and schema validation (no database)', () => {
  // Never connects: every request below is refused by a schema or by the
  // number normaliser before any handler touches the pool.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withRoutes(): FastifyInstance {
    return buildApp(config, { logStream: new LogCapture(), registration: { pool: idlePool, sender: new RecordingSender() } })
  }

  it('registers all three routes when registration deps are given (signal pin)', async () => {
    app = withRoutes()
    const create = await app.inject({ method: 'POST', url: SESSION, payload: {} })
    const code = await app.inject({ method: 'POST', url: `${SESSION}/${UNKNOWN_ID}/code`, payload: {} })
    const verify = await app.inject({ method: 'PUT', url: `${SESSION}/${UNKNOWN_ID}/verify`, payload: {} })
    for (const res of [create, code, verify]) expect(res.statusCode).toBe(400)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(config, { logStream: new LogCapture() })
    const res = await app.inject({ method: 'POST', url: SESSION, payload: { number: '+15550100000' } })
    expect(res.statusCode).toBe(404)
  })

  it.each([
    ['an unknown body key', 'POST', SESSION, { number: '+15550100000', extra: 1 }],
    ['a non-string number', 'POST', SESSION, { number: 15550100000 }],
    ['a malformed session id', 'POST', `${SESSION}/not-a-uuid/code`, { transport: 'sms' }],
    ['an unsupported transport', 'POST', `${SESSION}/${UNKNOWN_ID}/code`, { transport: 'voice' }],
    ['an unknown code-request key', 'POST', `${SESSION}/${UNKNOWN_ID}/code`, { transport: 'sms', to: '+1555' }],
    ['a non-six-digit code', 'PUT', `${SESSION}/${UNKNOWN_ID}/verify`, { code: '12345' }],
    ['a malformed verify id', 'PUT', `${SESSION}/1/verify`, { code: '123456' }],
  ] as const)('rejects %s with 400 VALIDATION_FAILED', async (_what, method, url, payload) => {
    app = withRoutes()
    const res = await app.inject({ method, url, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('rejects a number that is not E.164 with 400 INVALID_NUMBER, without echoing it', async () => {
    app = withRoutes()
    const res = await app.inject({ method: 'POST', url: SESSION, payload: { number: '555 0100 000' } })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('INVALID_NUMBER')
    expect(res.body).not.toContain('0100')
  })

  function withAccounts(): FastifyInstance {
    return buildApp(config, {
      logStream: new LogCapture(),
      registration: { pool: idlePool, sender: new RecordingSender() },
      accounts: { pool: idlePool },
    })
  }

  it('registers POST /v1/registration only when accounts deps are given (signal pin)', async () => {
    app = withRoutes()
    expect((await app.inject({ method: 'POST', url: REGISTER, payload: registerBody(UNKNOWN_ID) })).statusCode).toBe(404)
    await app.close()
    app = withAccounts()
    expect((await app.inject({ method: 'POST', url: REGISTER, payload: {} })).statusCode).toBe(400)
  })

  it('rate-limits POST /v1/registration per IP before validation: the 4th request from one IP is 429, another IP is not', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '3' }), {
      logStream: new LogCapture(),
      registration: { pool: idlePool, sender: new RecordingSender() },
      accounts: { pool: idlePool, now: frozenClock() },
    })
    // An unknown body key is a 400 at validation, so no request reaches the (unreachable) pool:
    // a 429 here can only come from a hook that runs before validation and before any hashing.
    const from = (ip: string) =>
      app?.inject({ method: 'POST', url: REGISTER, payload: registerBody(UNKNOWN_ID, { extra: 1 }), headers: { 'x-forwarded-for': ip } })
    for (let i = 0; i < 3; i += 1) expect((await from('203.0.113.9'))?.statusCode).toBe(400)
    const limited = await from('203.0.113.9')
    expect(limited?.statusCode).toBe(429)
    const body = limited?.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBe(20)
    expect(limited?.headers['retry-after']).toBe('20')
    expect((await from('203.0.113.10'))?.statusCode).toBe(400)
  })

  it.each([
    ['an unknown body key', { extra: 1 }],
    ['an unknown device key', { device: { name: 'x', password: DEVICE_PASSWORD, pushToken: 'y' } }],
    ['an unknown registrationLock key', { registrationLock: { pin: '1234', hint: 'cat' } }],
    ['a registrationLock without pin', { registrationLock: {} }],
    ['a too-short PIN', { registrationLock: { pin: '123' } }],
    ['a malformed sessionId', { sessionId: 'nope' }],
    ['a non-base64 identityKey', { identityKey: 'not base64!' }],
    ['a zero registrationId', { registrationId: 0 }],
    ['a string registrationId', { registrationId: '4321' }],
    ['a short device password', { device: { name: 'x', password: 'short' } }],
    ['a missing device', { device: undefined }],
  ])('rejects %s on POST /v1/registration with 400 before touching the database', async (_what, extra) => {
    app = withAccounts()
    const res = await app.inject({ method: 'POST', url: REGISTER, payload: registerBody(UNKNOWN_ID, extra) })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  // Its own Postgres schema, so this file never races other DB suites on the scratch DB.
  const schema = 'msgr_test_registration_routes'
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
    await pool.query('TRUNCATE registration_sessions')
  })

  function appWith(sender: VerificationSenderPort | undefined, capture = new LogCapture()): FastifyInstance {
    return buildApp(config, {
      logStream: capture,
      registration: sender === undefined ? { pool } : { pool, sender },
    })
  }

  async function createSession(target: FastifyInstance, number: string, ip = '198.51.100.1'): Promise<string> {
    const res = await target.inject({ method: 'POST', url: SESSION, payload: { number }, headers: { 'x-forwarded-for': ip } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { sessionId: string, nextCodeAt: number }
    expect(body.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(Number.isInteger(body.nextCodeAt)).toBe(true)
    return body.sessionId
  }

  function requestCode(target: FastifyInstance, id: string) {
    return target.inject({ method: 'POST', url: `${SESSION}/${id}/code`, payload: { transport: 'sms' } })
  }

  function verify(target: FastifyInstance, id: string, code: string) {
    return target.inject({ method: 'PUT', url: `${SESSION}/${id}/verify`, payload: { code } })
  }

  async function row(id: string): Promise<Record<string, unknown>> {
    const { rows } = await pool.query<Record<string, unknown>>('SELECT * FROM registration_sessions WHERE id = $1', [id])
    const found = rows[0]
    if (found === undefined) throw new Error(`no session row ${id}`)
    return found
  }

  function wrongCode(code: string): string {
    return String((Number(code) + 1) % 1_000_000).padStart(6, '0')
  }

  it('AC1: the log sender receives a six-digit code and the database holds only its Argon2id hash', async () => {
    const capture = new LogCapture()
    app = appWith(undefined, capture) // VERIFICATION_SENDER=log, built from config
    const id = await createSession(app, '+15550100001')
    const res = await requestCode(app, id)
    expect(res.statusCode).toBe(200)

    const line = await capture.waitFor('log sender line', (l) => l['msg'] === LOG_SENDER_MESSAGE)
    expect(line['level']).toBe(40)
    const code = line['verificationCode']
    if (typeof code !== 'string') throw new Error('log sender line carried no verificationCode')
    expect(code).toMatch(/^\d{6}$/)

    const stored = await row(id)
    expect(String(stored['code_hash']).startsWith('$argon2id$')).toBe(true)
    expect(stored['code_hash']).not.toBe(code)
    for (const [column, value] of Object.entries(stored)) {
      const text = Buffer.isBuffer(value) ? value.toString('latin1') : String(value)
      if (column !== 'code_hash') expect(text, column).not.toContain(code)
      expect(text, column).not.toContain('5550100001')
    }
    // The raw number never reaches a log line either.
    expect(capture.raw.join('\n')).not.toContain('5550100001')

    const ok = await verify(app, id, code)
    expect(ok.statusCode).toBe(200)
    expect(ok.json()).toEqual({ verified: true })
    const verified = await row(id)
    expect(verified['verified_at']).toBeInstanceOf(Date)
    expect(verified['code_hash']).toBeNull()
    expect(verified['destination_sealed']).toBeNull()
  })

  it('hands the sender the normalised number the session was created with', async () => {
    const sender = new RecordingSender()
    app = appWith(sender)
    const id = await createSession(app, '+1 (555) 010-0009')
    expect((await requestCode(app, id)).statusCode).toBe(200)
    expect(sender.sent.map((s) => s.e164)).toEqual(['+15550100009'])
  })

  it('AC2: a second code request within 60 seconds is 429 with retryAfter and mints no new code', async () => {
    const sender = new RecordingSender()
    app = appWith(sender)
    const id = await createSession(app, '+15550100002')
    expect((await requestCode(app, id)).statusCode).toBe(200)
    const before = await row(id)

    const again = await requestCode(app, id)
    expect(again.statusCode).toBe(429)
    const body = again.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(Number.isInteger(body.retryAfter)).toBe(true)
    expect(body.retryAfter).toBeGreaterThanOrEqual(1)
    expect(body.retryAfter).toBeLessThanOrEqual(60)
    expect(again.headers['retry-after']).toBe(String(body.retryAfter))

    expect(sender.sent).toHaveLength(1)
    const after = await row(id)
    expect(after['code_hash']).toBe(before['code_hash'])
    expect(after['codes_sent']).toBe(1)
  })

  it('allows a resend once the backoff has passed, up to five codes per session', async () => {
    const sender = new RecordingSender()
    app = appWith(sender)
    const id = await createSession(app, '+15550100012')
    for (let i = 0; i < 5; i += 1) {
      expect((await requestCode(app, id)).statusCode).toBe(200)
      // Move time instead of sleeping: the backoff is measured against next_code_at.
      await pool.query(`UPDATE registration_sessions SET next_code_at = now() - interval '1 second' WHERE id = $1`, [id])
    }
    const sixth = await requestCode(app, id)
    expect(sixth.statusCode).toBe(429)
    expect((sixth.json() as ErrorBody).retryAfter).toBeGreaterThanOrEqual(1)
    expect(sender.sent).toHaveLength(5)
  })

  it('AC3: after five wrong codes a sixth verify is 410 and the correct code is never accepted', async () => {
    const sender = new RecordingSender()
    app = appWith(sender)
    const id = await createSession(app, '+15550100003')
    expect((await requestCode(app, id)).statusCode).toBe(200)
    const code = sender.lastCode()

    for (let i = 1; i <= 5; i += 1) {
      const res = await verify(app, id, wrongCode(code))
      expect(res.statusCode).toBe(403)
      expect((res.json() as ErrorBody).error.code).toBe('INCORRECT_CODE')
      expect((await row(id))['attempts']).toBe(i)
    }
    const sixth = await verify(app, id, wrongCode(code))
    expect(sixth.statusCode).toBe(410)
    expect((sixth.json() as ErrorBody).error.code).toBe('SESSION_BURNED')

    const correct = await verify(app, id, code)
    expect(correct.statusCode).toBe(410)
    expect((await row(id))['verified_at']).toBeNull()
    // A burned session cannot mint a fresh code to start over either.
    await pool.query(`UPDATE registration_sessions SET next_code_at = now() - interval '1 second' WHERE id = $1`, [id])
    expect((await requestCode(app, id)).statusCode).toBe(410)
  })

  it('AC4: a non-E.164 spelling of a number maps to the same number_hash and the same hourly budget', async () => {
    app = appWith(new RecordingSender())
    const a = await createSession(app, '+15550100004', '198.51.100.4')
    const b = await createSession(app, '+1 (555) 010-0004', '198.51.100.5')
    const hashA = (await row(a))['number_hash']
    const hashB = (await row(b))['number_hash']
    expect(Buffer.isBuffer(hashA) && Buffer.isBuffer(hashB) && hashA.equals(hashB)).toBe(true)

    await createSession(app, '001-555-010-0004', '198.51.100.6')
    const fourth = await app.inject({
      method: 'POST',
      url: SESSION,
      payload: { number: '+1.555.010.0004' },
      headers: { 'x-forwarded-for': '198.51.100.7' },
    })
    expect(fourth.statusCode).toBe(429)
    expect((fourth.json() as ErrorBody).retryAfter).toBeGreaterThanOrEqual(1)
  })

  it('AC5: the eleventh session creation from one IP within an hour is 429', async () => {
    app = appWith(new RecordingSender())
    const ip = '203.0.113.7'
    for (let i = 0; i < 10; i += 1) await createSession(app, `+1555020${String(i).padStart(4, '0')}`, ip)
    const eleventh = await app.inject({
      method: 'POST',
      url: SESSION,
      payload: { number: '+15550209999' },
      headers: { 'x-forwarded-for': ip },
    })
    expect(eleventh.statusCode).toBe(429)
    const body = eleventh.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBeGreaterThanOrEqual(1)
    expect(body.retryAfter).toBeLessThanOrEqual(3600)

    // The limit is per IP: another address is unaffected ...
    await createSession(app, '+15550209998', '203.0.113.8')
    // ... and sessions older than the rolling hour stop counting.
    await pool.query(`UPDATE registration_sessions SET created_at = now() - interval '61 minutes' WHERE client_ip = $1::inet`, [ip])
    await createSession(app, '+15550209997', ip)
  })

  it('reads the client IP from the trusted proxy hop, not a client-forged leftmost entry', async () => {
    app = appWith(new RecordingSender())
    const id = await createSession(app, '+15550100013', '192.0.2.99, 203.0.113.50')
    expect((await row(id))['client_ip']).toBe('203.0.113.50')
  })

  it('treats an expired session as not found', async () => {
    app = appWith(new RecordingSender())
    const id = await createSession(app, '+15550100005')
    await pool.query(`UPDATE registration_sessions SET expires_at = now() - interval '1 second' WHERE id = $1`, [id])
    expect((await requestCode(app, id)).statusCode).toBe(404)
    expect((await verify(app, id, '123456')).statusCode).toBe(404)
  })

  it('sets a 15-minute expiry on creation', async () => {
    app = appWith(new RecordingSender())
    const id = await createSession(app, '+15550100006')
    const { rows } = await pool.query<{ ttl: number }>(
      'SELECT extract(epoch FROM expires_at - created_at)::int AS ttl FROM registration_sessions WHERE id = $1',
      [id],
    )
    expect(rows[0]?.ttl).toBe(15 * 60)
  })

  it('404s an unknown session and 409s a verify before any code was requested', async () => {
    app = appWith(new RecordingSender())
    expect((await requestCode(app, UNKNOWN_ID)).statusCode).toBe(404)
    const id = await createSession(app, '+15550100007')
    const res = await verify(app, id, '123456')
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('NO_CODE_REQUESTED')
  })

  it('commits the code before sending: a sender failure is 502 and still spends the resend slot', async () => {
    const sender = new RecordingSender()
    sender.fail = true
    app = appWith(sender)
    const id = await createSession(app, '+15550100008')
    const res = await requestCode(app, id)
    expect(res.statusCode).toBe(502)
    expect((res.json() as ErrorBody).error.code).toBe('VERIFICATION_SEND_FAILED')
    expect(res.body).not.toContain(sender.lastCode())
    expect((await row(id))['codes_sent']).toBe(1)
    expect((await requestCode(app, id)).statusCode).toBe(429)
  })
})

describe.skipIf(testDbUrl === undefined)(ACCOUNT_DB_SUITE, () => {
  const schema = 'msgr_test_account_creation_routes'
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

  function appWith(sender: VerificationSenderPort = new RecordingSender()): FastifyInstance {
    return buildApp(config, { logStream: new LogCapture(), registration: { pool, sender }, accounts: { pool } })
  }

  function register(target: FastifyInstance, sessionId: string, extra: Record<string, unknown> = {}) {
    return target.inject({ method: 'POST', url: REGISTER, payload: registerBody(sessionId, extra) })
  }

  async function registeredAci(target: FastifyInstance, e164: string): Promise<string> {
    const res = await register(target, await insertVerifiedSession(pool, e164))
    expect(res.statusCode).toBe(200)
    return (res.json() as { aci: string }).aci
  }

  function setLock(target: FastifyInstance, aci: string, pin: string) {
    const authorization = `Basic ${Buffer.from(`${aci}.1:${DEVICE_PASSWORD}`).toString('base64')}`
    return target.inject({ method: 'PUT', url: '/v1/accounts/registration-lock', payload: { pin }, headers: { authorization } })
  }

  async function deviceRows(aci: string): Promise<Array<{ device_id: number, password_hash: string }>> {
    const { rows } = await pool.query<{ device_id: number, password_hash: string }>(
      'SELECT device_id, password_hash FROM devices WHERE aci = $1 ORDER BY device_id',
      [aci],
    )
    return rows
  }

  it('AC1: a session verified over the wire registers device 1 with a hashed password, then is 409', async () => {
    const sender = new RecordingSender()
    app = appWith(sender)
    const created = await app.inject({ method: 'POST', url: SESSION, payload: { number: '+15550500001' } })
    const { sessionId } = created.json() as { sessionId: string }
    expect((await app.inject({ method: 'POST', url: `${SESSION}/${sessionId}/code`, payload: { transport: 'sms' } })).statusCode).toBe(200)
    expect(
      (await app.inject({ method: 'PUT', url: `${SESSION}/${sessionId}/verify`, payload: { code: sender.lastCode() } })).statusCode,
    ).toBe(200)

    const res = await register(app, sessionId)
    expect(res.statusCode).toBe(200)
    const body = res.json() as { aci: string, deviceId: number }
    expect(Object.keys(body).sort()).toEqual(['aci', 'deviceId'])
    expect(body.deviceId).toBe(1)
    expect(body.aci).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

    const { rows: accounts } = await pool.query('SELECT 1 FROM accounts WHERE aci = $1', [body.aci])
    expect(accounts).toHaveLength(1)
    const devices = await deviceRows(body.aci)
    expect(devices.map((d) => d.device_id)).toEqual([1])
    expect(devices[0]?.password_hash).not.toBe(DEVICE_PASSWORD)
    expect(devices[0]?.password_hash).not.toContain(DEVICE_PASSWORD)
    expect(await verifyCode(DEVICE_PASSWORD, devices[0]?.password_hash ?? '')).toBe(true)
    const { rows: keys } = await pool.query<{ public_key: Buffer }>('SELECT public_key FROM identity_keys WHERE aci = $1', [body.aci])
    expect(keys[0]?.public_key.toString('base64')).toBe(IDENTITY_KEY)

    const again = await register(app, sessionId)
    expect(again.statusCode).toBe(409)
    expect((again.json() as ErrorBody).error.code).toBe('SESSION_CONSUMED')
  })

  it('rate-limits a burst of random-UUID sessionIds per IP: 404, 404, 404, then 429; another IP still 404', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '3' }), {
      logStream: new LogCapture(),
      registration: { pool, sender: new RecordingSender() },
      accounts: { pool, now: frozenClock() },
    })
    const from = (ip: string) =>
      app?.inject({ method: 'POST', url: REGISTER, payload: registerBody(randomUUID()), headers: { 'x-forwarded-for': ip } })
    for (let i = 0; i < 3; i += 1) expect((await from('203.0.113.9'))?.statusCode).toBe(404)
    const limited = await from('203.0.113.9')
    expect(limited?.statusCode).toBe(429)
    expect((limited?.json() as ErrorBody).error.code).toBe('RATE_LIMITED')
    expect(limited?.headers['retry-after']).toBe('20')
    expect((await from('203.0.113.10'))?.statusCode).toBe(404)
  })

  it('refuses an unverified session with 403 and an unknown one with 404', async () => {
    app = appWith()
    const created = await app.inject({ method: 'POST', url: SESSION, payload: { number: '+15550500002' } })
    const { sessionId } = created.json() as { sessionId: string }
    expect((await register(app, sessionId)).statusCode).toBe(403)
    expect((await register(app, UNKNOWN_ID)).statusCode).toBe(404)
  })

  it('AC2: a locked number re-registering without a PIN is 423 {timeRemaining} and its devices are untouched', async () => {
    app = appWith()
    const aci = await registeredAci(app, '+15550500003')
    expect((await setLock(app, aci, '1234')).statusCode).toBe(204)
    await pool.query(`INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, 'second', 99)`, [aci])
    await pool.query(`INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, 1, 1, '\\x01')`, [aci])
    const before = await deviceRows(aci)

    const sessionId = await insertVerifiedSession(pool, '+15550500003')
    const res = await register(app, sessionId)
    expect(res.statusCode).toBe(423)
    const body = res.json() as ErrorBody & { timeRemaining: number }
    expect(body.error.code).toBe('REGISTRATION_LOCKED')
    expect(Number.isInteger(body.timeRemaining)).toBe(true)
    expect(body.timeRemaining).toBeGreaterThan(6 * 24 * 3600 * 1000)
    expect(body.timeRemaining).toBeLessThanOrEqual(7 * 24 * 3600 * 1000)

    expect(await deviceRows(aci)).toEqual(before)
    const { rows: prekeys } = await pool.query('SELECT 1 FROM one_time_prekeys WHERE aci = $1', [aci])
    expect(prekeys).toHaveLength(1)
    // The refused session is not spent: the same one can retry with the PIN.
    expect((await register(app, sessionId, { registrationLock: { pin: '1234' } })).statusCode).toBe(200)
  })

  it('answers a wrong PIN with 423 too, never revealing more than the lock', async () => {
    app = appWith()
    const aci = await registeredAci(app, '+15550500004')
    await setLock(app, aci, '1234')
    const res = await register(app, await insertVerifiedSession(pool, '+15550500004'), { registrationLock: { pin: '4321' } })
    expect(res.statusCode).toBe(423)
    expect((res.json() as ErrorBody).error.code).toBe('REGISTRATION_LOCKED')
    expect(res.body).not.toContain('4321')
    expect((await deviceRows(aci)).map((d) => d.device_id)).toEqual([1])
  })

  it('AC3: the correct PIN wipes old devices, prekeys and queued envelopes and creates a new device 1', async () => {
    app = appWith()
    const aci = await registeredAci(app, '+15550500005')
    await setLock(app, aci, '1234')
    await pool.query(`INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 2, 'second', 99)`, [aci])
    await pool.query(
      `INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, 1, 1, '\\x01'), ($1, 2, 1, '\\x02')`,
      [aci],
    )
    await pool.query(
      `INSERT INTO pq_one_time_prekeys (aci, device_id, key_id, public_key, signature) VALUES ($1, 2, 1, '\\x01', '\\x01')`,
      [aci],
    )
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
       VALUES (gen_random_uuid(), $1, 1, 1, '\\x00', now() + interval '1 day'), (gen_random_uuid(), $1, 2, 1, '\\x00', now() + interval '1 day')`,
      [aci],
    )
    const oldHash = (await deviceRows(aci))[0]?.password_hash

    const newPassword = 'another-device-password-0000'
    const res = await register(app, await insertVerifiedSession(pool, '+15550500005'), {
      device: { name: 'Pixel 9', password: newPassword },
      registrationLock: { pin: '1234' },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ aci, deviceId: 1 })

    const devices = await deviceRows(aci)
    expect(devices.map((d) => d.device_id)).toEqual([1])
    expect(devices[0]?.password_hash).not.toBe(oldHash)
    expect(await verifyCode(newPassword, devices[0]?.password_hash ?? '')).toBe(true)
    for (const table of ['one_time_prekeys', 'pq_one_time_prekeys', 'signed_prekeys', 'pq_last_resort_prekeys']) {
      const { rows } = await pool.query(`SELECT 1 FROM ${table} WHERE aci = $1`, [aci])
      expect(rows, table).toHaveLength(0)
    }
    const { rows: queued } = await pool.query('SELECT 1 FROM messages WHERE destination_aci = $1', [aci])
    expect(queued).toHaveLength(0)
  })
})
