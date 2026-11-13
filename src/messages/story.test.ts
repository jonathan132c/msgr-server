// MSGR-23.1-SERVER: the story envelope type on the 1:1 mailbox path, end to end through the production
// app and the scratch database. Expiry runs on the database clock (now()), so "a pinned clock" is the one
// now() a single INSERT writes both server_timestamp and expires_at from, and "the clock advanced 24 h and
// 1 s" is the stored row moved that far into the past. The group fan-out case lives in
// src/groups/routes.test.ts, the push payload cases in src/push/alert-delivery.test.ts.
import { randomBytes, randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { ENVELOPE_STORY, ENVELOPE_TYPE_CODES } from './envelope-type.js'
import { MESSAGE_TTL_DAYS, STORY_TTL_HOURS } from './message-store.js'
import { MailboxNotifier } from './notifier.js'
import type { WakeKind } from './notifier.js'
import { sweepExpiredMessagesOnce } from './sweep.js'

const DB_SUITE = 'story envelopes on the relay (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'
const basic = (aci: string, deviceId: number): string => `Basic ${Buffer.from(`${aci}.${deviceId}:${PASSWORD}`).toString('base64')}`

interface StoredRow {
  guid: string
  destination_device_id: number
  type: number
  story_ttl: boolean
  message_ttl: boolean
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_story_envelopes'
  let pool: Pool
  let passwordHash: string
  let app: FastifyInstance | undefined
  let kinds: Array<{ deviceId: number, kind: WakeKind }>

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
    kinds = []
    const mailbox = new class extends MailboxNotifier {
      override notify(aci: string, deviceId: number, onError?: (err: unknown) => void, kind: WakeKind = 'ordinary'): void {
        kinds.push({ deviceId, kind })
        super.notify(aci, deviceId, onError, kind)
      }
    }()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool }, mailbox })
  })

  afterEach(async () => {
    await app?.close()
    app = undefined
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

  function item(destinationDeviceId: number, destinationRegistrationId: number, type: string): Record<string, unknown> {
    return { destinationDeviceId, destinationRegistrationId, type, content: randomBytes(48).toString('base64') }
  }

  async function put(sender: string, recipient: string, messages: Record<string, unknown>[]) {
    if (app === undefined) throw new Error('no app')
    return app.inject({
      method: 'PUT', url: `/v1/messages/${recipient}`, headers: { authorization: basic(sender, 1) },
      payload: { timestamp: 1_700_000_000_123, messages },
    })
  }

  async function pull(aci: string, deviceId: number): Promise<Array<{ guid: string, type: string }>> {
    if (app === undefined) throw new Error('no app')
    const res = await app.inject({ method: 'GET', url: '/v1/messages', headers: { authorization: basic(aci, deviceId) } })
    expect(res.statusCode).toBe(200)
    return (res.json() as { messages: Array<{ guid: string, type: string }> }).messages
  }

  async function stored(recipient: string): Promise<StoredRow[]> {
    const { rows } = await pool.query<StoredRow>(
      `SELECT guid, destination_device_id, type,
              expires_at = server_timestamp + make_interval(hours => $2) AS story_ttl,
              expires_at = server_timestamp + make_interval(days => $3) AS message_ttl
       FROM messages WHERE destination_aci = $1 ORDER BY destination_device_id`,
      [recipient, STORY_TTL_HOURS, MESSAGE_TTL_DAYS],
    )
    return rows
  }

  /** One story for device 1 and one ciphertext for device 2 of a fresh recipient, stored through the PUT route. */
  async function storyAndCiphertext(): Promise<{ recipient: string, story: StoredRow, ciphertext: StoredRow }> {
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await put(sender, recipient, [item(1, 101, ENVELOPE_STORY), item(2, 102, 'ciphertext')])
    expect(res.statusCode, res.body).toBe(200)
    const [story, ciphertext] = await stored(recipient)
    if (story === undefined || ciphertext === undefined) throw new Error('both envelopes must be stored')
    return { recipient, story, ciphertext }
  }

  it('AC1: one story and one ciphertext for two devices are both stored; the story is code 7 expiring exactly 24 h after storage, the ciphertext keeps 30 days', async () => {
    const { recipient, story, ciphertext } = await storyAndCiphertext()
    expect(story).toMatchObject({ destination_device_id: 1, type: ENVELOPE_TYPE_CODES.story, story_ttl: true, message_ttl: false })
    expect(story.type).toBe(7)
    expect(ciphertext).toMatchObject({ destination_device_id: 2, type: ENVELOPE_TYPE_CODES.ciphertext, story_ttl: false, message_ttl: true })
    // The literal 24 hours, independent of the constant, so a changed STORY_TTL_HOURS is caught here too.
    const { rows } = await pool.query<{ exact: boolean }>(
      `SELECT expires_at = server_timestamp + interval '24 hours' AS exact FROM messages WHERE guid = $1`,
      [story.guid],
    )
    expect(rows).toEqual([{ exact: true }])
    // Delivery hands the story out as type "story", unchanged; the wake asked for is background-only.
    expect((await pull(recipient, 1)).map((m) => m.type)).toEqual(['story'])
    expect((await pull(recipient, 2)).map((m) => m.type)).toEqual(['ciphertext'])
    expect(kinds).toEqual([{ deviceId: 1, kind: 'ordinary' }, { deviceId: 2, kind: 'alertable' }])
  })

  it('AC4: 24 h and 1 s later the story is no longer served, the sweep deletes it by expiry, and the ciphertext remains', async () => {
    const { recipient, story, ciphertext } = await storyAndCiphertext()
    // Move the story 24 h 1 s into the past: exactly what the clock advancing that far looks like to the row.
    await pool.query(
      `UPDATE messages SET server_timestamp = server_timestamp - interval '24 hours 1 second',
                           expires_at = expires_at - interval '24 hours 1 second'
       WHERE guid = $1`,
      [story.guid],
    )
    // Before any sweep, the expires_at > now() read already stops serving it.
    expect(await pull(recipient, 1)).toEqual([])
    const before = await pool.query('SELECT 1 FROM messages WHERE guid = $1', [story.guid])
    expect(before.rowCount, 'no ack was sent: the row is still there until the sweep').toBe(1)

    expect(await sweepExpiredMessagesOnce(pool)).toBe(1)
    const left = await pool.query<{ guid: string }>('SELECT guid FROM messages WHERE destination_aci = $1', [recipient])
    expect(left.rows.map((r) => r.guid)).toEqual([ciphertext.guid])
    expect(await pull(recipient, 1)).toEqual([])
    expect((await pull(recipient, 2)).map((m) => m.guid)).toEqual([ciphertext.guid])
  })

  it('a story a minute short of 24 h is still served and survives the sweep', async () => {
    const { recipient, story } = await storyAndCiphertext()
    await pool.query(
      `UPDATE messages SET server_timestamp = server_timestamp - interval '23 hours 59 minutes',
                           expires_at = expires_at - interval '23 hours 59 minutes'
       WHERE guid = $1`,
      [story.guid],
    )
    expect(await sweepExpiredMessagesOnce(pool)).toBe(0)
    expect((await pull(recipient, 1)).map((m) => m.guid)).toEqual([story.guid])
  })

  it('AC5: an envelope typed stories is refused with 400 VALIDATION_FAILED and nothing is stored or woken', async () => {
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const res = await put(sender, recipient, [item(1, 101, 'stories')])
    expect(res.statusCode).toBe(400)
    expect((res.json() as { error: { code: string } }).error.code).toBe('VALIDATION_FAILED')
    expect(await stored(recipient)).toEqual([])
    expect(kinds).toEqual([])
  })
})
