// MSGR-1.11-SERVER: with a real mailbox (scratch Postgres), a supported version
// exchanges ciphertext end to end over HTTP send/pull/ack and the delivery
// socket, and an incompatible one stores and drains nothing. Skips LOUDLY
// without MSGR_TEST_DATABASE_URL; a skip is not evidence.
import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { compatVectorEnv } from '../testing/compat-vectors.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'
import { connectRaw, listen } from '../testing/ws-client.js'

const DB_SUITE = 'protocol compatibility round trips (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'
const COMPATIBLE = { 'x-msgr-protocol': '1', 'x-msgr-client': 'msgr-desktop/1.0.0 macos/14.5' }

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_compat'
  let pool: Pool
  let passwordHash: string
  let app: FastifyInstance | undefined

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

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function account(registrationId: number): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, $3)',
      [aci, passwordHash, registrationId],
    )
    return aci
  }

  function appWith(): FastifyInstance {
    app = buildApp(testConfig({ ...compatVectorEnv(), RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: new LogCapture(),
      logLevel: 'warn',
      accounts: { pool },
    })
    return app
  }

  function submit(target: FastifyInstance, from: string, to: string, content: string, headers: Record<string, string>) {
    return target.inject({
      method: 'PUT',
      url: `/v1/messages/${to}`,
      headers: { ...headers, authorization: basic(from, 1, PASSWORD) },
      payload: { timestamp: 1_700_000_000_123, messages: [{ destinationDeviceId: 1, destinationRegistrationId: 7, type: 'ciphertext', content }] },
    })
  }

  async function rows(aci: string): Promise<number> {
    const { rows: [row] } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE destination_aci = $1', [aci])
    return row?.n ?? -1
  }

  it('a supported declared version sends, pulls and acks ciphertext; a legacy client does too', async () => {
    const target = appWith()
    const sender = await account(11)
    const recipient = await account(7)
    for (const headers of [COMPATIBLE, {}]) {
      const content = randomBytes(48).toString('base64')
      expect((await submit(target, sender, recipient, content, headers)).statusCode).toBe(200)
      const pulled = await target.inject({ method: 'GET', url: '/v1/messages', headers: { ...headers, authorization: basic(recipient, 1, PASSWORD) } })
      expect(pulled.statusCode).toBe(200)
      const [envelope] = (pulled.json() as { messages: Array<{ guid: string, content: string }> }).messages
      expect(envelope?.content).toBe(content)
      const acked = await target.inject({ method: 'DELETE', url: `/v1/messages/${envelope?.guid ?? ''}`, headers: { ...headers, authorization: basic(recipient, 1, PASSWORD) } })
      expect(acked.statusCode).toBe(200)
      expect(await rows(recipient)).toBe(0)
    }
  })

  it('an incompatible sender stores nothing, and an incompatible recipient neither pulls nor acks', async () => {
    const target = appWith()
    const sender = await account(11)
    const recipient = await account(7)
    expect((await submit(target, sender, recipient, 'AAAA', { 'x-msgr-protocol': '0' })).statusCode).toBe(426)
    expect(await rows(recipient)).toBe(0)
    expect((await submit(target, sender, recipient, 'AAAA', COMPATIBLE)).statusCode).toBe(200)
    const auth = { authorization: basic(recipient, 1, PASSWORD), 'x-msgr-protocol': '2' }
    expect((await target.inject({ method: 'GET', url: '/v1/messages', headers: auth })).statusCode).toBe(426)
    expect((await target.inject({ method: 'DELETE', url: `/v1/messages/${randomUUID()}`, headers: auth })).statusCode).toBe(426)
    expect(await rows(recipient)).toBe(1)
  })

  it('the delivery socket hands a compatible client its ciphertext and refuses an incompatible one before draining', async () => {
    const target = appWith()
    const port = await listen(target)
    const sender = await account(11)
    const recipient = await account(7)
    const content = randomBytes(48).toString('base64')
    expect((await submit(target, sender, recipient, content, COMPATIBLE)).statusCode).toBe(200)

    const refused = await connectRaw(port, '/v1/websocket', basic(recipient, 1, PASSWORD), { 'x-msgr-protocol': '0' })
    expect(refused).toMatchObject({ kind: 'refused', status: 426 })
    expect(await rows(recipient)).toBe(1)

    const served = await connectRaw(port, '/v1/websocket', basic(recipient, 1, PASSWORD), COMPATIBLE)
    if (served.kind !== 'open') throw new Error(`expected the upgrade to succeed, got ${JSON.stringify(served)}`)
    try {
      const [frame] = await served.client.waitForFrames(1)
      expect((JSON.parse(frame ?? '{}') as { content: string }).content).toBe(content)
    } finally {
      served.client.socket.terminate()
    }
  })
})
