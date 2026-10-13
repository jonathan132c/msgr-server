import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { PushTokenStore } from './token-store.js'

const DB_SUITE = 'push token store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_push_token_store'
  let pool: Pool
  let store: PushTokenStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new PushTokenStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  async function account(deviceIds: number[] = [1]): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const deviceId of deviceIds) {
      await pool.query(
        `INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, 'unused', $3)`,
        [aci, deviceId, 1000 + deviceId],
      )
    }
    return aci
  }

  it('upserts one token per device, replacing the platform and token on change', async () => {
    const aci = await account([1, 2])
    await store.upsert(aci, 1, { platform: 'fcm', token: 'first' })
    await store.upsert(aci, 2, { platform: 'apns', token: 'other' })
    await store.upsert(aci, 1, { platform: 'apns', token: 'second' })
    expect(await store.get(aci, 1)).toEqual({ platform: 'apns', token: 'second' })
    expect(await store.get(aci, 2)).toEqual({ platform: 'apns', token: 'other' })
    expect(await store.get(aci, 3)).toBeUndefined()
  })

  it('deletes a device\'s token, and with onlyToken leaves a different (newer) token alone', async () => {
    const aci = await account()
    await store.upsert(aci, 1, { platform: 'fcm', token: 'current' })
    expect(await store.delete(aci, 1, 'stale')).toBe(false)
    expect(await store.get(aci, 1)).toEqual({ platform: 'fcm', token: 'current' })
    expect(await store.delete(aci, 1, 'current')).toBe(true)
    expect(await store.get(aci, 1)).toBeUndefined()
    await store.upsert(aci, 1, { platform: 'fcm', token: 'again' })
    expect(await store.delete(aci, 1)).toBe(true)
    expect(await store.delete(aci, 1)).toBe(false)
  })

  it('stores an apns-voip token beside the regular one without replacing it (MSGR-8.1)', async () => {
    const aci = await account([1])
    await store.upsert(aci, 1, { platform: 'apns', token: 'regular' })
    await store.upsert(aci, 1, { platform: 'apns-voip', token: 'voip' })
    expect(await store.get(aci, 1)).toEqual({ platform: 'apns', token: 'regular' })
    expect(await store.get(aci, 1, 'regular')).toEqual({ platform: 'apns', token: 'regular' })
    expect(await store.get(aci, 1, 'voip')).toEqual({ platform: 'apns-voip', token: 'voip' })
    // A rotated VoIP token replaces only the VoIP slot.
    await store.upsert(aci, 1, { platform: 'apns-voip', token: 'voip-2' })
    expect(await store.get(aci, 1, 'voip')).toEqual({ platform: 'apns-voip', token: 'voip-2' })
    expect(await store.get(aci, 1)).toEqual({ platform: 'apns', token: 'regular' })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM push_tokens WHERE aci = $1', [aci])
    expect(rows[0]?.n).toBe(2)
  })

  it('replaces only the regular slot when a device switches provider, keeping its VoIP token (MSGR-8.1)', async () => {
    const aci = await account([1])
    await store.upsert(aci, 1, { platform: 'apns', token: 'regular' })
    await store.upsert(aci, 1, { platform: 'apns-voip', token: 'voip' })
    await store.upsert(aci, 1, { platform: 'fcm', token: 'switched' })
    expect(await store.get(aci, 1)).toEqual({ platform: 'fcm', token: 'switched' })
    expect(await store.get(aci, 1, 'voip')).toEqual({ platform: 'apns-voip', token: 'voip' })
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM push_tokens WHERE aci = $1', [aci])
    expect(rows[0]?.n).toBe(2)
  })

  it('deletes both slots with no onlyToken, and with onlyToken just the named one (MSGR-8.1)', async () => {
    const aci = await account([1])
    await store.upsert(aci, 1, { platform: 'apns', token: 'regular' })
    await store.upsert(aci, 1, { platform: 'apns-voip', token: 'voip' })
    expect(await store.delete(aci, 1, 'voip')).toBe(true)
    expect(await store.get(aci, 1, 'voip')).toBeUndefined()
    expect(await store.get(aci, 1)).toEqual({ platform: 'apns', token: 'regular' })
    await store.upsert(aci, 1, { platform: 'apns-voip', token: 'voip' })
    expect(await store.delete(aci, 1)).toBe(true)
    expect(await store.get(aci, 1)).toBeUndefined()
    expect(await store.get(aci, 1, 'voip')).toBeUndefined()
  })

  it('answers undefined for the VoIP slot of a device with only a regular token', async () => {
    const aci = await account([1])
    await store.upsert(aci, 1, { platform: 'fcm', token: 'only' })
    expect(await store.get(aci, 1, 'voip')).toBeUndefined()
  })

  it('drops the token with its device (re-registration deletes devices)', async () => {
    const aci = await account([1])
    await store.upsert(aci, 1, { platform: 'fcm', token: 'gone-with-device' })
    await pool.query('DELETE FROM devices WHERE aci = $1', [aci])
    expect(await store.get(aci, 1)).toBeUndefined()
  })

  it('refuses a token for a device that does not exist', async () => {
    const aci = await account([1])
    await expect(store.upsert(aci, 9, { platform: 'fcm', token: 't' })).rejects.toThrow(/foreign key/)
  })
})
