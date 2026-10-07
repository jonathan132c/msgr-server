import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { LOG_SENDER_MESSAGE, VerificationSendError } from './verification-sender.js'
import type { VerificationSenderPort } from './verification-sender.js'

const DB_SUITE = 'registration routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const config = testConfig()
const SESSION = '/v1/registration/session'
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
