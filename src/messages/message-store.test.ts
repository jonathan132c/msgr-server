import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { ENVELOPE_TYPE_CODES, ENVELOPE_TYPES, envelopeTypeOf } from './envelope-type.js'
import { MessageStore } from './message-store.js'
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
})
