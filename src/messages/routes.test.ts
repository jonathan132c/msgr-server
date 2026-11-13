import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { ENVELOPE_TYPE_CODES } from './envelope-type.js'
import { MAILBOX_CAP, MESSAGE_TTL_DAYS } from './message-store.js'
import { MailboxNotifier } from './notifier.js'
import type { WakeKind } from './notifier.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { GET_MESSAGES_LIMIT, MAX_CONTENT_BYTES, MESSAGES_BODY_LIMIT, wakeKindOf } from './routes.js'

const DB_SUITE = 'mailbox submission routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  missingDevices?: number[]
  extraDevices?: number[]
  staleDevices?: number[]
}

interface Envelope {
  destinationDeviceId: number
  destinationRegistrationId: number
  type: string
  content: string
}

function envelope(destinationDeviceId: number, destinationRegistrationId: number, extra: Record<string, unknown> = {}): Envelope {
  return { destinationDeviceId, destinationRegistrationId, type: 'ciphertext', content: randomBytes(64).toString('base64'), ...extra }
}

function batch(messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { timestamp: 1_700_000_000_123, messages, ...extra }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that never moves, so every request below is "inside one minute" by construction. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

/** Records every notify() call, in order (and, since MSGR-8.1, the wake kind each asked for). */
class SpyNotifier extends MailboxNotifier {
  readonly calls: Array<{ aci: string, deviceId: number }> = []
  readonly kinds: WakeKind[] = []
  override notify(aci: string, deviceId: number, onError?: (err: unknown) => void, kind: WakeKind = 'ordinary'): void {
    this.calls.push({ aci, deviceId })
    this.kinds.push(kind)
    super.notify(aci, deviceId, onError, kind)
  }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('mailbox submission: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const url = `/v1/messages/${aci}`

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers PUT /v1/messages/:aci behind device auth when accounts deps are given', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1)]) })).statusCode).toBe(401)
  })

  it('does not register it on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1)]) })).statusCode).toBe(404)
  })

  it.each([
    ['a top-level source field', batch([envelope(1, 1)], { source: aci })],
    ['a sourceAci field', batch([envelope(1, 1)], { sourceAci: aci })],
    ['a per-envelope sourceDeviceId field', batch([envelope(1, 1, { sourceDeviceId: 1 })])],
    ['an empty batch', batch([])],
    ['51 envelopes', batch(Array.from({ length: 51 }, (_, i) => envelope(i + 1, 1)))],
    ['a type outside the envelope vocabulary', batch([envelope(1, 1, { type: 'plaintext' })])],
    ['non-base64 content', batch([envelope(1, 1, { content: '!!not base64!!' })])],
    ['empty content', batch([envelope(1, 1, { content: '' })])],
    ['destinationDeviceId 0', batch([envelope(0, 1)])],
    ['a missing destinationRegistrationId', batch([{ destinationDeviceId: 1, type: 'ciphertext', content: 'AAAA' }])],
    ['a missing timestamp', { messages: [envelope(1, 1)] }],
    ['a string timestamp', batch([envelope(1, 1)], { timestamp: '1700000000123' })],
    ['callOffer: true on a ciphertext envelope (MSGR-8.1)', batch([envelope(1, 1, { callOffer: true })])],
    ['callOffer: true on a sync envelope (MSGR-8.1)', batch([envelope(1, 1, { type: 'sync', callOffer: true })])],
    ['callOffer: true on a story envelope (MSGR-23.1)', batch([envelope(1, 1, { type: 'story', callOffer: true })])],
    ['type stories, one letter off the story type (MSGR-23.1)', batch([envelope(1, 1, { type: 'stories' })])],
    ['a non-boolean callOffer (MSGR-8.1)', batch([envelope(1, 1, { type: 'call', callOffer: 'yes' })])],
  ])('rejects %s with 400 before auth', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('accepts callOffer on a call envelope, true or false, and callOffer: false on any type, past validation (401, not 400; MSGR-8.1)', async () => {
    app = withIdlePool()
    for (const extra of [{ type: 'call', callOffer: true }, { type: 'call', callOffer: false }, { callOffer: false }, { type: 'call' }]) {
      expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1, extra)]) })).statusCode).toBe(401)
    }
  })

  it('maps only callOffer === true to the call-offer wake (MSGR-8.1)', () => {
    expect(wakeKindOf({ callOffer: true })).toBe('call-offer')
    expect(wakeKindOf({ callOffer: false })).toBe('ordinary')
    expect(wakeKindOf({})).toBe('ordinary')
    expect(wakeKindOf(undefined)).toBe('ordinary')
  })

  it('asks no wake at all for a typing indicator (MSGR-5.16-SERVER)', () => {
    expect(wakeKindOf({ type: 'typing' })).toBe('none')
    expect(wakeKindOf({ type: 'typing', callOffer: false })).toBe('none')
  })

  it('makes only a prekey or ciphertext envelope alertable; sync, receipt and a non-offer call are ordinary (MSGR-1.17-SERVER)', () => {
    for (const type of ['ciphertext', 'prekey']) {
      expect(wakeKindOf({ type })).toBe('alertable')
      expect(wakeKindOf({ type, callOffer: false })).toBe('alertable')
    }
    // MSGR-23.1-SERVER: a story is background-only, never alertable.
    for (const type of ['receipt', 'sync', 'call', 'story']) {
      expect(wakeKindOf({ type })).toBe('ordinary')
      expect(wakeKindOf({ type, callOffer: false })).toBe('ordinary')
    }
    expect(wakeKindOf({ type: 'call', callOffer: true })).toBe('call-offer')
  })

  it('rejects a non-uuid aci and any query string with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url: '/v1/messages/not-an-aci', payload: batch([envelope(1, 1)]) })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: `${url}?x=1`, payload: batch([envelope(1, 1)]) })).statusCode).toBe(400)
  })

  it('accepts a multi-MiB batch of large envelopes past body parsing (401, not 413)', async () => {
    app = withIdlePool()
    // 8 x 256 KiB is ~2.8 MB of base64: well past fastify's 1 MiB default bodyLimit.
    const big = Array.from({ length: 8 }, (_, i) => envelope(i + 1, 1, { content: randomBytes(MAX_CONTENT_BYTES).toString('base64') }))
    const payload = JSON.stringify(batch(big))
    expect(payload.length).toBeGreaterThan(2 * 1024 * 1024)
    expect(payload.length).toBeLessThan(MESSAGES_BODY_LIMIT)
    const res = await app.inject({ method: 'PUT', url, payload, headers: { 'content-type': 'application/json' } })
    expect(res.statusCode).toBe(401)
  })
})

describe('pull and ack routes (MSGR-1.7): wiring, auth and schema before any database work (no database)', () => {
  let idlePool: Pool
  const guid = '0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a'

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers GET /v1/messages and DELETE /v1/messages/:guid behind device auth', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: '/v1/messages' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `/v1/messages/${guid}` })).statusCode).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: '/v1/messages' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `/v1/messages/${guid}` })).statusCode).toBe(404)
  })

  it.each([
    ['GET with a query string', 'GET', '/v1/messages?limit=5'],
    ['DELETE with a non-uuid guid', 'DELETE', '/v1/messages/not-a-guid'],
    ['DELETE with a query string', 'DELETE', `/v1/messages/${guid}?x=1`],
  ] as const)('rejects %s with 400 before auth', async (_what, method, url) => {
    app = withIdlePool()
    const res = await app.inject({ method, url })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_messages_routes'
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

  /**
   * An account whose devices (id -> registrationId) are written directly
   * (registration itself is MSGR-1.4's suite). Every device shares PASSWORD.
   */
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

  function appWith(capture = new LogCapture(), mailbox: MailboxNotifier = new SpyNotifier()): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      logLevel: 'warn',
      accounts: { pool, now: frozenClock() },
      mailbox,
    })
  }

  async function messageRows(destinationAci: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE destination_aci = $1', [destinationAci])
    return rows[0]?.n ?? -1
  }

  async function submit(target: FastifyInstance, senderAci: string, recipientAci: string, payload: unknown, senderDevice = 1) {
    return target.inject({
      method: 'PUT',
      url: `/v1/messages/${recipientAci}`,
      payload: payload as Record<string, unknown>,
      headers: { authorization: basic(senderAci, senderDevice, PASSWORD) },
    })
  }

  it('AC1: a batch addressing only device 1 of devices 1 and 2 is 409 missingDevices [2] and stores nothing', async () => {
    const spy = new SpyNotifier()
    app = appWith(new LogCapture(), spy)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101)]))
    expect(res.statusCode).toBe(409)
    const body = res.json() as ErrorBody
    expect(body.missingDevices).toEqual([2])
    expect(body.extraDevices).toEqual([])
    expect(body.error.code).toBe('MISMATCHED_DEVICES')
    expect(await messageRows(recipient)).toBe(0)
    expect(spy.calls).toEqual([])
  })

  it('reports an addressed device the recipient does not have as extraDevices', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101), envelope(3, 5)]))
    expect(res.statusCode).toBe(409)
    expect(res.json()).toMatchObject({ missingDevices: [], extraDevices: [3] })
    expect(await messageRows(recipient)).toBe(0)
  })

  it('AC2: a stale destinationRegistrationId for device 1 is 410 staleDevices [1] and stores nothing', async () => {
    const spy = new SpyNotifier()
    app = appWith(new LogCapture(), spy)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 100), envelope(2, 102)]))
    expect(res.statusCode).toBe(410)
    const body = res.json() as ErrorBody
    expect(body.staleDevices).toEqual([1])
    expect(body.error.code).toBe('STALE_DEVICES')
    expect(await messageRows(recipient)).toBe(0)
    expect(spy.calls).toEqual([])
  })

  it('answers 409 rather than 410 when the batch has both a missing device and a stale one', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 100)]))
    expect(res.statusCode).toBe(409)
  })

  it('AC3: a valid batch for both devices stores two rows with the authenticated sender as source, expiring in 30 days', async () => {
    app = appWith()
    const sender = await account({ 1: 11, 2: 12 })
    const recipient = await account({ 1: 101, 2: 102 })
    const one = envelope(1, 101, { type: 'prekey' })
    const two = envelope(2, 102)
    // The sender authenticates as its device 2, so a source taken from anywhere else would differ.
    const res = await submit(app, sender, recipient, batch([one, two]), 2)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({})

    const { rows } = await pool.query<{
      destination_device_id: number
      source_aci: string
      source_device_id: number
      type: number
      content: Buffer
      client_timestamp: string
      ttl_seconds: number
      ttl_is_calendar_days: boolean
      server_age_seconds: number
    }>(
      `SELECT destination_device_id, source_aci, source_device_id, type, content, client_timestamp,
              extract(epoch FROM expires_at - server_timestamp)::float8 AS ttl_seconds,
              expires_at = server_timestamp + make_interval(days => $2) AS ttl_is_calendar_days,
              extract(epoch FROM now() - server_timestamp)::float8 AS server_age_seconds
       FROM messages WHERE destination_aci = $1 ORDER BY destination_device_id`,
      [recipient, MESSAGE_TTL_DAYS],
    )
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row.source_aci).toBe(sender)
      expect(row.source_device_id).toBe(2)
      // "30 days out" is calendar days in the session TimeZone: across a DST change the elapsed time is
      // 30 days +/- 1 hour, so pin the calendar arithmetic and bound the elapsed seconds instead.
      expect(row.ttl_is_calendar_days).toBe(true)
      expect(Math.abs(row.ttl_seconds - MESSAGE_TTL_DAYS * 24 * 60 * 60)).toBeLessThanOrEqual(60 * 60)
      expect(row.server_age_seconds).toBeLessThan(60)
      expect(row.client_timestamp).toBe('1700000000123')
    }
    expect(rows.map((r) => r.type)).toEqual([ENVELOPE_TYPE_CODES.prekey, ENVELOPE_TYPE_CODES.ciphertext])
    expect(rows.map((r) => r.content.toString('base64'))).toEqual([one.content, two.content])
  })

  it('AC4: an envelope whose content decodes to 256 KiB + 1 byte is 400 and nothing is stored', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const oversized = envelope(2, 102, { content: randomBytes(MAX_CONTENT_BYTES + 1).toString('base64') })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101), oversized]))
    expect(res.statusCode).toBe(400)
    const body = res.json() as ErrorBody
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message).toContain('messages[1].content')
    expect(await messageRows(recipient)).toBe(0)
  })

  it('accepts content of exactly 256 KiB', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101, { content: randomBytes(MAX_CONTENT_BYTES).toString('base64') })]))
    expect(res.statusCode).toBe(200)
    expect(await messageRows(recipient)).toBe(1)
  })

  it('rejects a batch that addresses one device twice with 400 and stores nothing', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101), envelope(1, 101)]))
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain('messages[1].destinationDeviceId')
    expect(await messageRows(recipient)).toBe(0)
  })

  it('answers 404 for an aci with no account', async () => {
    app = appWith()
    const sender = await account({ 1: 11 })
    const res = await submit(app, sender, randomUUID(), batch([envelope(1, 1)]))
    expect(res.statusCode).toBe(404)
  })

  it('own-device fan-out: writing to the own aci expects every device but the sender', async () => {
    app = appWith()
    const self = await account({ 1: 11, 2: 12, 3: 13 })
    const ok = await submit(app, self, self, batch([envelope(2, 12, { type: 'sync' }), envelope(3, 13, { type: 'sync' })]))
    expect(ok.statusCode).toBe(200)
    expect(await messageRows(self)).toBe(2)

    // Addressing the sending device itself is an extra device, not a self-delivery.
    const own = await submit(app, self, self, batch([envelope(1, 11), envelope(2, 12), envelope(3, 13)]))
    expect(own.statusCode).toBe(409)
    expect(own.json()).toMatchObject({ missingDevices: [], extraDevices: [1] })
    expect(await messageRows(self)).toBe(2)
  })

  it('notifies each addressed device only after the batch has committed', async () => {
    const seenAtNotify: Array<Promise<number>> = []
    // A separate pooled connection can only see committed rows, so the count
    // read at notify time proves the transaction had already committed.
    class CommitProbe extends SpyNotifier {
      override notify(aci: string, deviceId: number, onError?: (err: unknown) => void): void {
        seenAtNotify.push(
          pool
            .query<{ n: number }>(
              'SELECT count(*)::int AS n FROM messages WHERE destination_aci = $1 AND destination_device_id = $2',
              [aci, deviceId],
            )
            .then((r) => r.rows[0]?.n ?? -1),
        )
        super.notify(aci, deviceId, onError)
      }
    }
    const probe = new CommitProbe()
    let woke = 0
    app = appWith(new LogCapture(), probe)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    probe.subscribe(recipient, 2, () => {
      woke += 1
    })
    const res = await submit(app, sender, recipient, batch([envelope(1, 101), envelope(2, 102)]))
    expect(res.statusCode).toBe(200)
    expect(probe.calls).toEqual([
      { aci: recipient, deviceId: 1 },
      { aci: recipient, deviceId: 2 },
    ])
    expect(woke).toBe(1)
    expect(await Promise.all(seenAtNotify)).toEqual([1, 1])
  })

  it('notifies a flagged call offer as call-offer and every other envelope as ordinary, per device, and never stores the flag (MSGR-8.1)', async () => {
    const spy = new SpyNotifier()
    app = appWith(new LogCapture(), spy)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102, 3: 103 })
    const res = await submit(app, sender, recipient, batch([
      envelope(1, 101, { type: 'call', callOffer: true }),
      envelope(2, 102, { type: 'call' }),
      envelope(3, 103, { type: 'call', callOffer: false }),
    ]))
    expect(res.statusCode).toBe(200)
    expect(spy.calls.map((c) => c.deviceId)).toEqual([1, 2, 3])
    expect(spy.kinds).toEqual(['call-offer', 'ordinary', 'ordinary'])
    const { rows } = await pool.query<{ type: number }>(
      'SELECT type FROM messages WHERE destination_aci = $1 ORDER BY destination_device_id',
      [recipient],
    )
    expect(rows.map((r) => r.type)).toEqual([ENVELOPE_TYPE_CODES.call, ENVELOPE_TYPE_CODES.call, ENVELOPE_TYPE_CODES.call])
    const pulled = await app.inject({ method: 'GET', url: '/v1/messages', headers: { authorization: basic(recipient, 1, PASSWORD) } })
    expect(pulled.statusCode).toBe(200)
    const delivered = (pulled.json() as { messages: Array<Record<string, unknown>> }).messages
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.['type']).toBe('call')
    expect(delivered[0]).not.toHaveProperty('callOffer')
  })

  it('stores and drains a typing indicator but notifies it with no wake, while a message beside it still wakes (MSGR-5.16-SERVER)', async () => {
    const spy = new SpyNotifier()
    app = appWith(new LogCapture(), spy)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await submit(app, sender, recipient, batch([
      envelope(1, 101, { type: 'typing' }),
      envelope(2, 102, { type: 'ciphertext' }),
    ]))
    expect(res.statusCode).toBe(200)
    expect(spy.calls.map((c) => c.deviceId)).toEqual([1, 2])
    // MSGR-1.17-SERVER: a ciphertext is the alertable kind; the typing beside it still asks no wake.
    expect(spy.kinds).toEqual(['none', 'alertable'])
    const pulled = await app.inject({ method: 'GET', url: '/v1/messages', headers: { authorization: basic(recipient, 1, PASSWORD) } })
    expect((pulled.json() as { messages: Array<Record<string, unknown>> }).messages.map((m) => m['type'])).toEqual(['typing'])
  })

  it(`holds each device's mailbox at ${MAILBOX_CAP}, dropping the oldest with a warn log that carries no content`, async () => {
    const capture = new LogCapture()
    app = appWith(capture)
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    // Device 1 is already full; device 2 holds one old envelope that must survive.
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, server_timestamp, expires_at)
       SELECT gen_random_uuid(), $1, 1, 1, '\\x00'::bytea, now() - make_interval(secs => $2 - i), now() + interval '1 day'
       FROM generate_series(1, $2) AS i`,
      [recipient, MAILBOX_CAP],
    )
    const { rows: oldest } = await pool.query<{ guid: string }>(
      'SELECT guid FROM messages WHERE destination_aci = $1 AND destination_device_id = 1 ORDER BY server_timestamp LIMIT 1',
      [recipient],
    )
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, server_timestamp, expires_at)
       VALUES (gen_random_uuid(), $1, 2, 1, '\\x00', now() - interval '1 day', now() + interval '1 day')`,
      [recipient],
    )

    const one = envelope(1, 101)
    const res = await submit(app, sender, recipient, batch([one, envelope(2, 102)]))
    expect(res.statusCode).toBe(200)

    const { rows: counts } = await pool.query<{ destination_device_id: number, n: number }>(
      `SELECT destination_device_id, count(*)::int AS n FROM messages WHERE destination_aci = $1
       GROUP BY destination_device_id ORDER BY destination_device_id`,
      [recipient],
    )
    expect(counts).toEqual([
      { destination_device_id: 1, n: MAILBOX_CAP },
      { destination_device_id: 2, n: 2 },
    ])
    const { rows: gone } = await pool.query('SELECT 1 FROM messages WHERE guid = $1', [oldest[0]?.guid])
    expect(gone).toHaveLength(0)

    const warn = await capture.waitFor('mailbox cap warn line', (l) => l['msg'] === 'mailbox cap reached; dropped oldest envelopes')
    expect(warn['level']).toBe(40)
    expect(warn['destinationDeviceId']).toBe(1)
    expect(warn['dropped']).toBe(1)
    expect(capture.raw.join('\n')).not.toContain(one.content)
  })

  describe('blocked senders (MSGR-2.5)', () => {
    async function block(target: FastifyInstance, blocker: string, blocked: string): Promise<void> {
      const res = await target.inject({ method: 'PUT', url: `/v1/accounts/blocks/${blocked}`, headers: { authorization: basic(blocker, 1, PASSWORD) } })
      expect(res.statusCode).toBe(204)
    }

    async function unblock(target: FastifyInstance, blocker: string, blocked: string): Promise<void> {
      const res = await target.inject({ method: 'DELETE', url: `/v1/accounts/blocks/${blocked}`, headers: { authorization: basic(blocker, 1, PASSWORD) } })
      expect(res.statusCode).toBe(204)
    }

    it('MSGR-2.5 AC1: B has blocked A; A\'s batch is 200, no row is stored, nothing is notified and nothing is logged', async () => {
      const spy = new SpyNotifier()
      const capture = new LogCapture()
      app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
        logStream: capture,
        accounts: { pool, now: frozenClock() },
        mailbox: spy,
      })
      const a = await account({ 1: 11 })
      const c = await account({ 1: 12 })
      const b = await account({ 1: 101, 2: 102 })
      await block(app, b, a)
      const payload = batch([envelope(1, 101), envelope(2, 102)])

      const blocked = await submit(app, a, b, payload)
      expect(blocked.statusCode).toBe(200)
      expect(blocked.json()).toEqual({})
      expect(await messageRows(b)).toBe(0)
      expect(spy.calls).toEqual([])
      // The same batch from an unblocked sender: identical status, body and content type.
      const control = await submit(app, c, b, payload)
      expect(control.statusCode).toBe(blocked.statusCode)
      expect(control.body).toBe(blocked.body)
      expect(control.headers['content-type']).toBe(blocked.headers['content-type'])
      expect(control.headers['content-length']).toBe(blocked.headers['content-length'])
      expect(await messageRows(b)).toBe(2)

      // Both requests' completion lines are written; the blocked one carries no
      // warning and nothing naming the block or the blocked sender.
      // Wait on the access lines themselves: both submits' 'request completed'.
      const completed = (): number => capture.lines().filter((l) => l['msg'] === 'request completed').length
      await capture.waitFor('both submit completion lines', () => completed() >= 2)
      const lines = capture.lines().filter((l) => (l['level'] as number) >= 40)
      expect(lines).toEqual([])
      expect(capture.raw.join('\n').toLowerCase()).not.toContain('blocked')
    })

    it('MSGR-2.5: a blocked sender gets the same 409 and 410 as an unblocked one for a wrong device set', async () => {
      app = appWith()
      const a = await account({ 1: 11 })
      const c = await account({ 1: 12 })
      const b = await account({ 1: 101, 2: 102 })
      await block(app, b, a)
      for (const payload of [batch([envelope(1, 101)]), batch([envelope(1, 101), envelope(2, 999)])]) {
        const blocked = await submit(app, a, b, payload)
        const control = await submit(app, c, b, payload)
        expect([409, 410]).toContain(blocked.statusCode)
        expect(blocked.statusCode).toBe(control.statusCode)
        const strip = (body: ErrorBody) => ({ ...body, error: { ...body.error, requestId: '' } })
        expect(strip(blocked.json() as ErrorBody)).toEqual(strip(control.json() as ErrorBody))
      }
      expect(await messageRows(b)).toBe(0)
    })

    it('MSGR-2.5 AC2: after B unblocks A, A\'s next batch is stored and notified normally', async () => {
      const spy = new SpyNotifier()
      app = appWith(new LogCapture(), spy)
      const a = await account({ 1: 11 })
      const b = await account({ 1: 101 })
      await block(app, b, a)
      expect((await submit(app, a, b, batch([envelope(1, 101)]))).statusCode).toBe(200)
      expect(await messageRows(b)).toBe(0)
      expect(spy.calls).toEqual([])

      await unblock(app, b, a)
      const res = await submit(app, a, b, batch([envelope(1, 101)]))
      expect(res.statusCode).toBe(200)
      expect(await messageRows(b)).toBe(1)
      expect(spy.calls).toEqual([{ aci: b, deviceId: 1 }])
    })

    it('MSGR-2.5: a block is one-way and does not touch own-device sync', async () => {
      const spy = new SpyNotifier()
      app = appWith(new LogCapture(), spy)
      const a = await account({ 1: 11 })
      const b = await account({ 1: 101, 2: 102 })
      await block(app, b, a)
      expect((await submit(app, b, a, batch([envelope(1, 11)]))).statusCode).toBe(200)
      expect(await messageRows(a)).toBe(1)
      expect((await submit(app, b, b, batch([envelope(2, 102, { type: 'sync' })]))).statusCode).toBe(200)
      expect(await messageRows(b)).toBe(1)
    })
  })

  describe('GET /v1/messages and DELETE /v1/messages/:guid (MSGR-1.7)', () => {
    interface PendingBody {
      messages: Array<{ guid: string, type: string, sourceAci: string, sourceDeviceId: number, timestamp: number, content: string }>
      more: boolean
    }

    async function pull(target: FastifyInstance, aci: string, deviceId = 1): Promise<PendingBody> {
      const res = await target.inject({ method: 'GET', url: '/v1/messages', headers: { authorization: basic(aci, deviceId, PASSWORD) } })
      expect(res.statusCode).toBe(200)
      return res.json() as PendingBody
    }

    async function ack(target: FastifyInstance, aci: string, guid: string, deviceId = 1) {
      return target.inject({ method: 'DELETE', url: `/v1/messages/${guid}`, headers: { authorization: basic(aci, deviceId, PASSWORD) } })
    }

    it('AC5: GET then DELETE for one envelope, then a following GET omits it and DELETE on an unknown guid is 404', async () => {
      const registry = new MetricsRegistry()
      app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
        logStream: new LogCapture(),
        logLevel: 'warn',
        accounts: { pool, now: frozenClock() },
        metrics: registry,
      })
      const sender = await account({ 1: 11 })
      const recipient = await account({ 1: 101 })
      const first = envelope(1, 101, { type: 'prekey' })
      expect((await submit(app, sender, recipient, batch([first]))).statusCode).toBe(200)
      expect((await submit(app, sender, recipient, batch([envelope(1, 101)], { timestamp: 1_700_000_000_999 }))).statusCode).toBe(200)

      const before = await pull(app, recipient)
      expect(before.more).toBe(false)
      expect(before.messages).toHaveLength(2)
      expect(before.messages[0]).toEqual({
        guid: expect.any(String) as string,
        type: 'prekey',
        sourceAci: sender,
        sourceDeviceId: 1,
        timestamp: 1_700_000_000_123,
        content: first.content,
      })
      const acked = before.messages[0]?.guid ?? ''

      const del = await ack(app, recipient, acked)
      expect(del.statusCode).toBe(200)
      expect(del.json()).toEqual({})
      expect(registry.counter('msgr_envelopes_acked_total', '').value).toBe(1)

      const after = await pull(app, recipient)
      expect(after.messages.map((m) => m.guid)).toEqual([before.messages[1]?.guid])

      const again = await ack(app, recipient, acked)
      expect(again.statusCode).toBe(404)
      expect((again.json() as ErrorBody).error.code).toBe('NOT_FOUND')
      expect((await ack(app, recipient, randomUUID())).statusCode).toBe(404)
      expect(registry.counter('msgr_envelopes_acked_total', '').value).toBe(1)
    })

    it('never lets one device delete another device\'s envelope (404, row kept)', async () => {
      app = appWith()
      const sender = await account({ 1: 11 })
      const recipient = await account({ 1: 101, 2: 102 })
      expect((await submit(app, sender, recipient, batch([envelope(1, 101), envelope(2, 102)]))).statusCode).toBe(200)
      const mine = (await pull(app, recipient, 1)).messages[0]?.guid ?? ''
      expect((await ack(app, recipient, mine, 2)).statusCode).toBe(404)
      expect((await ack(app, sender, mine, 1)).statusCode).toBe(404)
      expect((await pull(app, recipient, 1)).messages.map((m) => m.guid)).toEqual([mine])
    })

    it('pages at GET_MESSAGES_LIMIT oldest-first with more: true, then more: false', async () => {
      app = appWith()
      const recipient = await account({ 1: 101 })
      await pool.query(
        `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id, type, content,
                               server_timestamp, expires_at)
         SELECT gen_random_uuid(), $1, 1, $1, 2, 1, '\\x00',
                timestamptz '2026-01-01T00:00:00Z' + make_interval(secs => i), now() + interval '1 day'
         FROM generate_series(1, $2::int) AS i`,
        [recipient, GET_MESSAGES_LIMIT + 5],
      )
      const page = await pull(app, recipient)
      expect(page.messages).toHaveLength(GET_MESSAGES_LIMIT)
      expect(page.more).toBe(true)
      const { rows: oldest } = await pool.query<{ guid: string }>(
        'SELECT guid FROM messages WHERE destination_aci = $1 ORDER BY server_timestamp LIMIT 1',
        [recipient],
      )
      expect(page.messages[0]?.guid).toBe(oldest[0]?.guid)
      for (const m of page.messages) expect((await ack(app, recipient, m.guid)).statusCode).toBe(200)
      const rest = await pull(app, recipient)
      expect(rest.messages).toHaveLength(5)
      expect(rest.more).toBe(false)
    })

    it('answers 401 with a wrong password', async () => {
      app = appWith()
      const recipient = await account({ 1: 101 })
      const res = await app.inject({ method: 'GET', url: '/v1/messages', headers: { authorization: basic(recipient, 1, 'wrong-password') } })
      expect(res.statusCode).toBe(401)
    })
  })
})
