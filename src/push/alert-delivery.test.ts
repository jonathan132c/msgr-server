import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, apnsTestEnv, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { ApnsPushSender, LogPushSender } from './push-sender.js'

const SUITE = 'visible APNs delivery through real registration and mailbox (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(SUITE)
const PASSWORD = 'synthetic-alert-device-password'
const TOKEN = 'ab'.repeat(32)
const basic = (aci: string): string => `Basic ${Buffer.from(`${aci}.1:${PASSWORD}`).toString('base64')}`
interface PostedPush { headers: Record<string, string>, payload: unknown }

describe.skipIf(testDbUrl === undefined)(SUITE, () => {
  let pool: Pool
  let passwordHash: string
  let app: FastifyInstance
  let sender: string
  let recipient: string
  let pushes: PostedPush[]

  beforeAll(async () => {
    await resetSchema('msgr_test_visible_alerts')
    pool = scratchPool('msgr_test_visible_alerts')
    await runMigrations(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })
  afterAll(async () => pool.end())
  afterEach(async () => app.close())

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
    async function account(): Promise<string> {
      const aci = randomUUID()
      await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
      await pool.query(
        'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 11)',
        [aci, passwordHash],
      )
      return aci
    }
    sender = await account()
    recipient = await account()
    pushes = []
    const config = testConfig({ ...apnsTestEnv(), RATE_LIMIT_PER_MIN: '100000' })
    if (config.apns === undefined) throw new Error('APNs fixture is required')
    app = buildApp(config, {
      accounts: { pool }, logStream: new LogCapture(),
      push: { senders: {
        apns: new ApnsPushSender(config.apns, async (_origin, _path, headers, body) => {
          pushes.push({ headers, payload: JSON.parse(body) as unknown })
          return { status: 200, body: '' }
        }),
        fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip'),
      } },
    })
  })

  async function register(alertNotifications?: boolean): Promise<void> {
    const response = await app.inject({
      method: 'PUT', url: '/v1/accounts/push', headers: { authorization: basic(recipient) },
      payload: { platform: 'apns', token: TOKEN, ...(alertNotifications === undefined ? {} : { alertNotifications }) },
    })
    expect(response.statusCode).toBe(204)
  }

  async function enqueue(type: string): Promise<void> {
    const response = await app.inject({
      method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender) },
      payload: { timestamp: Date.now(), messages: [{ destinationDeviceId: 1, destinationRegistrationId: 11,
        type, content: Buffer.from('opaque encrypted content').toString('base64') }] },
    })
    expect(response.statusCode).toBe(200)
    await vi.waitFor(() => expect(pushes).toHaveLength(1))
  }

  it('delivers a generic visible alert without requiring the receiving app to run', async () => {
    await register(true)
    await enqueue('prekey')
    expect(pushes[0]?.headers['apns-push-type']).toBe('alert')
    expect(pushes[0]?.headers['apns-priority']).toBe('10')
    expect(pushes[0]?.headers['apns-collapse-id']).toBe('msgr-messages')
    expect(Number(pushes[0]?.headers['apns-expiration'])).toBeGreaterThan(Date.now() / 1000 + 86_000)
    expect(pushes[0]?.payload).toEqual({
      aps: { alert: { title: 'msgr', body: 'New message' }, sound: 'default', 'content-available': 1, 'mutable-content': 1 },
      'msgr.remote-alert': true,
    })
    expect(JSON.stringify(pushes)).not.toContain('opaque encrypted content')
    const queued = await pool.query('SELECT count(*)::int AS count FROM messages WHERE destination_aci=$1', [recipient])
    expect(queued.rows[0]).toEqual({ count: 1 })
  })

  it.each(['receipt', 'sync', 'call', 'story'])('keeps %s traffic silent on an opted-in iPhone', async type => {
    await register(true)
    await enqueue(type)
    expect(pushes[0]?.headers['apns-push-type']).toBe('background')
    expect(pushes[0]?.payload).toEqual({ aps: { 'content-available': 1 } })
  })

  /** An older message the phone was already alerted for and has not drained (type code 1 = ciphertext). */
  async function seedAlertedCiphertext(): Promise<void> {
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, server_timestamp, expires_at)
       VALUES (gen_random_uuid(), $1, 1, 1, '\\x00', now() - interval '1 minute', now() + interval '1 day')`,
      [recipient],
    )
  }

  it.each(['sync', 'receipt', 'story'])('keeps %s silent, with no collapse id or sound, while an older ciphertext is still pending (MSGR-1.17-SERVER)', async type => {
    await register(true)
    await seedAlertedCiphertext()
    await enqueue(type)
    expect(pushes[0]?.headers['apns-push-type']).toBe('background')
    expect(pushes[0]?.headers).not.toHaveProperty('apns-collapse-id')
    expect(pushes[0]?.payload).toEqual({ aps: { 'content-available': 1 } })
  })

  it('MSGR-23.1-SERVER: offline with an alerted ciphertext pending, a story sends the background payload and a new ciphertext the alert', async () => {
    await register(true)
    await seedAlertedCiphertext()
    await enqueue('story')
    expect(pushes[0]?.headers['apns-push-type']).toBe('background')
    expect(pushes[0]?.headers['apns-priority']).toBe('5')
    expect(JSON.stringify(pushes[0]?.payload)).not.toContain('alert')
    expect(pushes[0]?.payload).toEqual({ aps: { 'content-available': 1 } })
    const story = await pool.query<{ type: number }>('SELECT type FROM messages WHERE destination_aci = $1 AND type = 7', [recipient])
    expect(story.rowCount).toBe(1)
  })

  it('MSGR-23.1-SERVER: the same offline device with an alerted ciphertext pending still gets the alert for a new ciphertext', async () => {
    await register(true)
    await seedAlertedCiphertext()
    await enqueue('ciphertext')
    expect(pushes[0]?.headers['apns-push-type']).toBe('alert')
    expect(pushes[0]?.payload).toEqual({
      aps: { alert: { title: 'msgr', body: 'New message' }, sound: 'default', 'content-available': 1, 'mutable-content': 1 },
      'msgr.remote-alert': true,
    })
  })

  it('sends no push at all for typing; the first push is the alert for the message sent after it (MSGR-5.16-SERVER)', async () => {
    await register(true)
    const typing = await app.inject({
      method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender) },
      payload: { timestamp: Date.now(), messages: [{ destinationDeviceId: 1, destinationRegistrationId: 11,
        type: 'typing', content: Buffer.from('opaque encrypted content').toString('base64') }] },
    })
    expect(typing.statusCode).toBe(200)
    // Had typing woken the device, its push would be first and the message's would sit inside the debounce window.
    await enqueue('ciphertext')
    expect(pushes).toHaveLength(1)
    expect(pushes[0]?.headers['apns-push-type']).toBe('alert')
  })

  it('preserves silent delivery for an older app that has not opted in', async () => {
    await register()
    await enqueue('ciphertext')
    expect(pushes[0]?.headers['apns-push-type']).toBe('background')
  })

  it('resets the capability when an older app registers the same token again', async () => {
    await register(true)
    await register()
    await enqueue('ciphertext')
    expect(pushes[0]?.headers['apns-push-type']).toBe('background')
  })
})
