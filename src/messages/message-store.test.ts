import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { ENVELOPE_TYPE_CODES, ENVELOPE_TYPES, envelopeTypeOf } from './envelope-type.js'
import { MAILBOX_CAP, MESSAGE_TTL_DAYS, MessageStore, STORY_TTL_HOURS } from './message-store.js'
import type { MessageBatch, OutgoingEnvelope } from './message-store.js'

const DB_SUITE = 'message store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe('envelope type codes', () => {
  it('gives every wire type a distinct code that maps back, with ciphertext pinned to 1', () => {
    const codes = ENVELOPE_TYPES.map((type) => ENVELOPE_TYPE_CODES[type])
    expect(new Set(codes).size).toBe(ENVELOPE_TYPES.length)
    for (const type of ENVELOPE_TYPES) expect(envelopeTypeOf(ENVELOPE_TYPE_CODES[type])).toBe(type)
    expect(ENVELOPE_TYPE_CODES.ciphertext).toBe(1)
    expect(envelopeTypeOf(99)).toBeUndefined()
  })

  it('MSGR-23.1-SERVER: pins the whole persisted code map, story appended as 7 and last in the schema enum', () => {
    expect(ENVELOPE_TYPE_CODES).toEqual({ ciphertext: 1, prekey: 2, receipt: 3, typing: 4, sync: 5, call: 6, story: 7 })
    expect(ENVELOPE_TYPES).toEqual(['prekey', 'ciphertext', 'receipt', 'typing', 'sync', 'call', 'story'])
    expect(envelopeTypeOf(7)).toBe('story')
    expect(envelopeTypeOf(8)).toBeUndefined()
  })
})

function out(destinationDeviceId: number, destinationRegistrationId: number): OutgoingEnvelope {
  return { destinationDeviceId, destinationRegistrationId, type: ENVELOPE_TYPE_CODES.ciphertext, content: randomBytes(32) }
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_message_store'
  let pool: Pool
  let store: MessageStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new MessageStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account with devices id -> registrationId (rows only: these tests never authenticate). */
  async function account(devices: Record<number, number>): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const [deviceId, registrationId] of Object.entries(devices)) {
      await pool.query(
        `INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, 'unused', $3)`,
        [aci, Number(deviceId), registrationId],
      )
    }
    return aci
  }

  function to(destinationAci: string, sourceAci: string, messages: OutgoingEnvelope[], sourceDeviceId = 1): MessageBatch {
    return { destinationAci, sourceAci, sourceDeviceId, clientTimestamp: 42, messages }
  }

  async function rows(aci: string): Promise<number> {
    const { rows: r } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM messages WHERE destination_aci = $1', [aci])
    return r[0]?.n ?? -1
  }

  it('refuses a missing and an extra device in one answer, ascending, writing nothing', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 10, 2: 20, 4: 40 })
    const result = await store.storeBatch(to(recipient, sender, [out(5, 1), out(2, 20), out(3, 1)]))
    expect(result).toEqual({ kind: 'device-mismatch', missingDevices: [1, 4], extraDevices: [3, 5] })
    expect(await rows(recipient)).toBe(0)
  })

  it('refuses stale registration ids, ascending, writing nothing', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 10, 2: 20, 3: 30 })
    const result = await store.storeBatch(to(recipient, sender, [out(3, 31), out(2, 20), out(1, 11)]))
    expect(result).toEqual({ kind: 'stale-devices', staleDevices: [1, 3] })
    expect(await rows(recipient)).toBe(0)
  })

  it('stores one row per envelope with the guids it returns, and drops nothing under the cap', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 10, 2: 20 })
    const result = await store.storeBatch(to(recipient, sender, [out(1, 10), out(2, 20)]))
    expect(result.kind).toBe('stored')
    if (result.kind !== 'stored') return
    expect(result.dropped).toEqual([])
    const { rows: stored } = await pool.query<{ guid: string, destination_device_id: number }>(
      'SELECT guid, destination_device_id FROM messages WHERE destination_aci = $1 ORDER BY destination_device_id',
      [recipient],
    )
    expect(stored.map((r) => r.guid)).toEqual(result.guids)
  })

  it('MSGR-23.1-SERVER: a story row expires exactly STORY_TTL_HOURS after storage, a ciphertext row MESSAGE_TTL_DAYS', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 10, 2: 20 })
    const story: OutgoingEnvelope = { ...out(1, 10), type: ENVELOPE_TYPE_CODES.story }
    expect((await store.storeBatch(to(recipient, sender, [story, out(2, 20)]))).kind).toBe('stored')
    const { rows: stored } = await pool.query<{ type: number, story_ttl: boolean, message_ttl: boolean }>(
      `SELECT type,
              expires_at = server_timestamp + make_interval(hours => $2) AS story_ttl,
              expires_at = server_timestamp + make_interval(days => $3) AS message_ttl
       FROM messages WHERE destination_aci = $1 ORDER BY destination_device_id`,
      [recipient, STORY_TTL_HOURS, MESSAGE_TTL_DAYS],
    )
    expect(STORY_TTL_HOURS).toBe(24)
    expect(stored).toEqual([
      { type: 7, story_ttl: true, message_ttl: false },
      { type: ENVELOPE_TYPE_CODES.ciphertext, story_ttl: false, message_ttl: true },
    ])
  })

  it('answers unknown-recipient for an aci with no account', async () => {
    const sender = await account({ 1: 1 })
    expect(await store.storeBatch(to(randomUUID(), sender, [out(1, 1)]))).toEqual({ kind: 'unknown-recipient' })
  })

  it('leaves the sending device out of the expected set on its own aci', async () => {
    const self = await account({ 1: 10, 2: 20 })
    expect((await store.storeBatch(to(self, self, [out(2, 20)], 1))).kind).toBe('stored')
    expect((await store.storeBatch(to(self, self, [out(1, 10)], 2))).kind).toBe('stored')
    // Device 2 addressing itself: its own device is extra and device 1 is missing.
    expect(await store.storeBatch(to(self, self, [out(2, 20)], 2))).toEqual({
      kind: 'device-mismatch',
      missingDevices: [1],
      extraDevices: [2],
    })
  })

  it('MSGR-2.5: a batch from a sender the recipient has blocked is blocked, writing nothing and trimming nothing', async () => {
    const sender = await account({ 1: 1 })
    const recipient = await account({ 1: 10 })
    // An envelope already queued from someone else must survive untouched.
    expect((await store.storeBatch(to(recipient, await account({ 1: 2 }), [out(1, 10)]))).kind).toBe('stored')
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [recipient, sender])
    expect(await store.storeBatch(to(recipient, sender, [out(1, 10)]))).toEqual({ kind: 'blocked' })
    expect(await rows(recipient)).toBe(1)
    // The block runs one way only: the recipient can still write to the sender.
    expect((await store.storeBatch(to(sender, recipient, [out(1, 1)]))).kind).toBe('stored')
  })

  it('MSGR-11.5: a blocked batch runs the same INSERT and trim as a stored one, then rolls both back', async () => {
    const sender = await account({ 1: 1 })
    const other = await account({ 1: 2 })
    const recipient = await account({ 1: 10 })
    // A full mailbox, so the trim inside the savepoint really deletes the oldest envelope.
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id,
                             type, content, client_timestamp, server_timestamp, expires_at)
       SELECT gen_random_uuid(), $1, 1, $2, 1, $3, '\\x00'::bytea, 1, now() - make_interval(secs => i), now() + interval '1 day'
       FROM generate_series(1, $4::int) AS i`,
      [recipient, other, ENVELOPE_TYPE_CODES.ciphertext, MAILBOX_CAP],
    )
    const oldest = async (): Promise<string | undefined> => (await pool.query<{ guid: string }>(
      'SELECT guid FROM messages WHERE destination_aci = $1 ORDER BY server_timestamp, guid LIMIT 1',
      [recipient],
    )).rows[0]?.guid
    const before = await oldest()
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [recipient, sender])

    // A dedicated pool whose every client records its SQL text, so the test reads the statements storeBatch issued.
    const sql: string[] = []
    const recording = scratchPool(schema)
    recording.on('connect', (client) => {
      const query = client.query.bind(client) as (...args: unknown[]) => unknown
      ;(client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
        const text = args[0]
        sql.push(typeof text === 'string' ? text : (text as { text: string }).text)
        return query(...args)
      }
    })
    try {
      expect(await new MessageStore(recording).storeBatch(to(recipient, sender, [out(1, 10)]))).toEqual({ kind: 'blocked' })
    } finally {
      await recording.end()
    }

    const at = (needle: string): number => sql.findIndex((text) => text.includes(needle))
    const savepoint = at('SAVEPOINT blocked_batch')
    const insert = at('INSERT INTO messages')
    const trim = at('DELETE FROM messages m USING excess')
    const rollback = at('ROLLBACK TO SAVEPOINT blocked_batch')
    expect(savepoint).toBeGreaterThanOrEqual(0)
    expect([savepoint < insert, insert < trim, trim < rollback]).toEqual([true, true, true])
    expect(sql.slice(rollback + 1).some((text) => text.includes('INSERT') || text.includes('DELETE'))).toBe(false)
    // Rolled back: the backlog is exactly as it was, oldest envelope included, and the sender's envelope is gone.
    expect(await rows(recipient)).toBe(MAILBOX_CAP)
    expect(await oldest()).toBe(before)
    const { rows: fromSender } = await pool.query('SELECT 1 FROM messages WHERE source_aci = $1', [sender])
    expect(fromSender).toHaveLength(0)
  })

  it('MSGR-2.5: a blocked sender still gets the same mismatch and stale answers as an unblocked one', async () => {
    const blocked = await account({ 1: 1 })
    const unblocked = await account({ 1: 2 })
    const recipient = await account({ 1: 10, 2: 20 })
    await pool.query('INSERT INTO blocks (blocker_aci, blocked_aci) VALUES ($1, $2)', [recipient, blocked])
    for (const messages of [[out(1, 10)], [out(1, 10), out(2, 21)]]) {
      const a = await store.storeBatch(to(recipient, blocked, messages))
      const b = await store.storeBatch(to(recipient, unblocked, messages))
      expect(a.kind).not.toBe('blocked')
      expect(a).toEqual(b)
    }
    expect(await rows(recipient)).toBe(0)
  })

  /**
   * One row written directly, so server_timestamp, type and expiry are under
   * the test's control. server_timestamp is a fixed instant minus secondsAgo
   * (not now(): each statement's now() differs, which would break ties).
   */
  async function pending(
    aci: string,
    deviceId: number,
    secondsAgo: number,
    extra: { guid?: string, type?: number, expiresInSeconds?: number, clientTimestamp?: number, content?: Buffer } = {},
  ): Promise<string> {
    const guid = extra.guid ?? randomUUID()
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id, type, content,
                             client_timestamp, server_timestamp, expires_at)
       VALUES ($1, $2, $3, $4, 2, $5, $6, $7,
               timestamptz '2026-01-01T00:00:00Z' - make_interval(secs => $8), now() + make_interval(secs => $9))`,
      [guid, aci, deviceId, aci, extra.type ?? ENVELOPE_TYPE_CODES.ciphertext, extra.content ?? randomBytes(8),
        extra.clientTimestamp ?? 1_700_000_000_123, secondsAgo, extra.expiresInSeconds ?? 3600],
    )
    return guid
  }

  describe('listPending (MSGR-1.7)', () => {
    it('returns the wire-contract fields, oldest server timestamp first', async () => {
      const aci = await account({ 1: 10 })
      const content = randomBytes(16)
      const newest = await pending(aci, 1, 1)
      const oldest = await pending(aci, 1, 30, { type: ENVELOPE_TYPE_CODES.prekey, content, clientTimestamp: 1_700_000_000_999 })
      const middle = await pending(aci, 1, 10)
      const page = await store.listPending(aci, 1, 10)
      expect(page.more).toBe(false)
      expect(page.messages.map((m) => m.guid)).toEqual([oldest, middle, newest])
      expect(page.messages[0]).toEqual({
        guid: oldest,
        type: 'prekey',
        sourceAci: aci,
        sourceDeviceId: 2,
        timestamp: 1_700_000_000_999,
        content: content.toString('base64'),
      })
    })

    it('MSGR-6.1: a group-tagged row carries groupId; a 1:1 row has no groupId key at all', async () => {
      const sender = await account({ 1: 1 })
      const aci = await account({ 1: 10 })
      const stored = await store.storeBatch(to(aci, sender, [out(1, 10)]))
      expect(stored.kind).toBe('stored')
      const groupId = randomUUID()
      const tagged = await pending(aci, 1, 30)
      await pool.query('UPDATE messages SET group_id = $2 WHERE guid = $1', [tagged, groupId])
      const page = await store.listPending(aci, 1, 10)
      expect(page.messages).toHaveLength(2)
      expect(page.messages[0]?.guid).toBe(tagged)
      expect(page.messages[0]?.groupId).toBe(groupId)
      expect(page.messages[1]).not.toHaveProperty('groupId')
      const { rows: direct } = await pool.query<{ group_id: string | null }>(
        'SELECT group_id FROM messages WHERE destination_aci = $1 AND guid <> $2',
        [aci, tagged],
      )
      expect(direct).toEqual([{ group_id: null }])
    })

    it('breaks a server-timestamp tie by guid', async () => {
      const aci = await account({ 1: 10 })
      const high = await pending(aci, 1, 5, { guid: 'ffffffff-0000-4000-8000-000000000000' })
      const low = await pending(aci, 1, 5, { guid: '00000000-0000-4000-8000-000000000000' })
      expect((await store.listPending(aci, 1, 10)).messages.map((m) => m.guid)).toEqual([low, high])
    })

    it('stops at limit and says more when older-than-the-rest envelopes remain', async () => {
      const aci = await account({ 1: 10 })
      const guids = [await pending(aci, 1, 3), await pending(aci, 1, 2), await pending(aci, 1, 1)]
      const page = await store.listPending(aci, 1, 2)
      expect(page.messages.map((m) => m.guid)).toEqual(guids.slice(0, 2))
      expect(page.more).toBe(true)
      expect((await store.listPending(aci, 1, 3)).more).toBe(false)
    })

    it('skips excluded guids, other devices, expired rows and unknown type codes', async () => {
      const aci = await account({ 1: 10, 2: 20 })
      const kept = await pending(aci, 1, 4)
      const excluded = await pending(aci, 1, 3)
      await pending(aci, 2, 5)
      await pending(aci, 1, 6, { expiresInSeconds: -1 })
      await pending(aci, 1, 7, { type: 99 })
      const page = await store.listPending(aci, 1, 10, [excluded])
      expect(page.messages.map((m) => m.guid)).toEqual([kept])
    })
  })

  describe('deleteByGuid (MSGR-1.7)', () => {
    it('deletes the envelope from the owner device and says not-found the second time', async () => {
      const aci = await account({ 1: 10 })
      const guid = await pending(aci, 1, 1)
      expect(await store.deleteByGuid(guid, aci, 1)).toEqual({ kind: 'deleted' })
      expect(await rows(aci)).toBe(0)
      expect(await store.deleteByGuid(guid, aci, 1)).toEqual({ kind: 'not-found' })
    })

    it('never deletes another device\'s or another account\'s envelope', async () => {
      const aci = await account({ 1: 10, 2: 20 })
      const other = await account({ 1: 10 })
      const guid = await pending(aci, 1, 1)
      expect(await store.deleteByGuid(guid, aci, 2)).toEqual({ kind: 'not-found' })
      expect(await store.deleteByGuid(guid, other, 1)).toEqual({ kind: 'not-found' })
      expect(await rows(aci)).toBe(1)
    })
  })
})
