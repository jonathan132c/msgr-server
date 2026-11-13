import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { MessageStore } from '../messages/message-store.js'
import { buildApp } from '../server/app.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'
import { connectRaw, listen, within } from '../testing/ws-client.js'
import type { RawClient } from '../testing/ws-client.js'
import { LogPushSender } from './push-sender.js'
import type { PushOptions } from './push-sender.js'

const DB_SUITE = 'MSGR20 unacknowledged socket wake (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)
const PASSWORD = 'synthetic-msgr20-test-password'
const basic = (aci: string): string => `Basic ${Buffer.from(`${aci}.1:${PASSWORD}`).toString('base64')}`

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  let pool: Pool
  let passwordHash: string
  beforeAll(async () => {
    await resetSchema('msgr_test_stalled_socket')
    pool = scratchPool('msgr_test_stalled_socket')
    await runMigrations(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })
  afterAll(async () => pool.end())

  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 11)', [aci, passwordHash],
    )
    return aci
  }

  it.each([false, true])('the real unacknowledged socket produces APNs (visible alerts: %s)', async alertNotifications => {
    const sender = await account()
    const recipient = await account()
    const capture = new LogCapture()
    const recording = new LogPushSender('apns')
    let signal: () => void = () => undefined
    const sent = new Promise<void>((resolve) => { signal = resolve })
    const apns = { send: async (token: string, options?: PushOptions): Promise<void> => {
      await recording.send(token, options); signal()
    } }
    const app: FastifyInstance = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      accounts: { pool }, logStream: capture, logLevel: 'debug',
      push: { senders: { apns, fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') } },
    })
    let client: RawClient | undefined
    try {
      const port = await listen(app)
      const registered = await app.inject({
        method: 'PUT', url: '/v1/accounts/push', headers: { authorization: basic(recipient) },
        payload: { platform: 'apns', token: 'ab'.repeat(32), alertNotifications },
      })
      expect(registered.statusCode).toBe(204)
      const opened = await connectRaw(port, '/v1/websocket', basic(recipient))
      if (opened.kind !== 'open') throw new Error('synthetic recipient websocket did not open')
      client = opened.client
      const response = await app.inject({
        method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender) },
        payload: {
          timestamp: Date.now(), messages: [{ destinationDeviceId: 1, destinationRegistrationId: 11,
            type: 'prekey', content: Buffer.from('synthetic opaque ciphertext').toString('base64') }],
        },
      })
      expect(response.statusCode).toBe(200)
      const frames = await client.waitForFrames(1)
      const envelope = JSON.parse(frames[0] ?? '{}') as { guid: string }
      expect(recording.wakes).toHaveLength(0)
      await within('APNs fallback while real socket remains unacknowledged', 5_000, sent)
      expect(recording.wakes).toEqual([{ platform: 'apns', payload: alertNotifications ? {
        aps: { alert: { title: 'msgr', body: 'New message' }, sound: 'default', 'content-available': 1, 'mutable-content': 1 },
        'msgr.remote-alert': true,
      } : { aps: { 'content-available': 1 } } }])
      expect(await new MessageStore(pool).hasPending(recipient, 1)).toBe(true)
      // Push does not acknowledge or delete mail; only the receiving client's ACK can do that.
      client.socket.send(JSON.stringify({ ack: envelope.guid }))
      await capture.waitFor('client ACK reached the real server', (line) => line['msg'] === 'websocket ack processed')
      expect(await new MessageStore(pool).hasPending(recipient, 1)).toBe(false)
      expect(capture.raw.join('\n')).not.toContain('ab'.repeat(32))
    } finally {
      client?.socket.terminate()
      await app.close()
    }
  })

  it('a typing-only backlog is not pending for a wake recheck, yet still drains; a message makes it pending (MSGR-5.16-SERVER)', async () => {
    const sender = await account()
    const recipient = await account()
    const app: FastifyInstance = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      accounts: { pool }, logStream: new LogCapture(),
      push: { senders: { apns: new LogPushSender('apns'), fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') } },
    })
    const put = async (type: string): Promise<void> => {
      const response = await app.inject({
        method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender) },
        payload: { timestamp: Date.now(), messages: [{ destinationDeviceId: 1, destinationRegistrationId: 11,
          type, content: Buffer.from('synthetic opaque ciphertext').toString('base64') }] },
      })
      expect(response.statusCode).toBe(200)
    }
    try {
      const store = new MessageStore(pool)
      await put('typing')
      expect(await store.hasPending(recipient, 1)).toBe(false)
      expect(await store.hasPending(recipient, 1, true)).toBe(false)
      expect((await store.listPending(recipient, 1, 10)).messages.map((e) => e.type)).toEqual(['typing'])
      await put('ciphertext')
      expect(await store.hasPending(recipient, 1)).toBe(true)
      expect(await store.hasPending(recipient, 1, true)).toBe(true)
    } finally {
      await app.close()
    }
  })

  it('a story-only backlog is pending for a background recheck but never alert-worthy, and drains as type story (MSGR-23.1-SERVER)', async () => {
    const sender = await account()
    const recipient = await account()
    const app: FastifyInstance = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      accounts: { pool }, logStream: new LogCapture(),
      push: { senders: { apns: new LogPushSender('apns'), fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') } },
    })
    try {
      const response = await app.inject({
        method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender) },
        payload: { timestamp: Date.now(), messages: [{ destinationDeviceId: 1, destinationRegistrationId: 11,
          type: 'story', content: Buffer.from('synthetic opaque ciphertext').toString('base64') }] },
      })
      expect(response.statusCode).toBe(200)
      const store = new MessageStore(pool)
      expect(await store.hasPending(recipient, 1)).toBe(true)
      expect(await store.hasPending(recipient, 1, true)).toBe(false)
      expect((await store.listPending(recipient, 1, 10)).messages.map((e) => e.type)).toEqual(['story'])
    } finally {
      await app.close()
    }
  })
})
