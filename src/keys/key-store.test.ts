import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import { KeyStore, ONE_TIME_POOL_CAP } from './key-store.js'
import type { KeyUpload, OneTimeKey, SignedKey } from './key-store.js'
import { CURVE_KEY_TYPE, CURVE_RAW_KEY_BYTES, KYBER_PUBLIC_KEY_BYTES } from './routes.js'

const DB_SUITE = 'key store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

// The store treats keys as opaque bytes (the route validates their format, against
// native vectors in routes.test.ts), so random bytes in the canonical shape suffice here.
/** Public keys in their wire shape: curve 0x05 + 32 bytes; Kyber the raw 1568 bytes (no type byte on the wire). */
function curve(): Buffer {
  return Buffer.concat([Buffer.from([CURVE_KEY_TYPE]), randomBytes(CURVE_RAW_KEY_BYTES)])
}
function kyber(): Buffer {
  return randomBytes(KYBER_PUBLIC_KEY_BYTES)
}
function signed(keyId: number, publicKey: Buffer): SignedKey {
  return { keyId, publicKey, signature: randomBytes(64) }
}
function oneTimes(from: number, n: number): OneTimeKey[] {
  return Array.from({ length: n }, (_, i) => ({ keyId: from + i, publicKey: curve() }))
}
function pqOneTimes(from: number, n: number): SignedKey[] {
  return Array.from({ length: n }, (_, i) => signed(from + i, kyber()))
}

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_key_store'
  let pool: Pool
  let store: KeyStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new KeyStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /** An account with an identity key and the given devices (rows only: these tests never authenticate). */
  async function account(deviceIds: number[] = [1]): Promise<{ aci: string, identityKey: Buffer }> {
    const aci = randomUUID()
    const identityKey = curve()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query('INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2)', [aci, identityKey])
    for (const deviceId of deviceIds) {
      await pool.query(
        `INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, 'unused', $3)`,
        [aci, deviceId, 1000 + deviceId],
      )
    }
    return { aci, identityKey }
  }

  function upload(identityKey: Buffer, extra: Partial<KeyUpload> = {}): KeyUpload {
    return {
      identityKey,
      signedPreKey: signed(1, curve()),
      pqLastResortPreKey: signed(1, kyber()),
      oneTimePreKeys: [],
      pqOneTimePreKeys: [],
      ...extra,
    }
  }

  async function rows(table: string, aci: string): Promise<number> {
    const { rows: r } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE aci = $1`, [aci])
    return r[0]?.n ?? 0
  }

  async function allKeyRows(aci: string): Promise<number> {
    let n = 0
    for (const table of ['signed_prekeys', 'pq_last_resort_prekeys', 'one_time_prekeys', 'pq_one_time_prekeys']) {
      n += await rows(table, aci)
    }
    return n
  }

  it('AC2: two concurrent fetches of one device receive different one-time keys', async () => {
    const { aci, identityKey } = await account()
    expect(await store.setKeys(aci, 1, upload(identityKey, { oneTimePreKeys: oneTimes(1, 2), pqOneTimePreKeys: pqOneTimes(1, 2) })))
      .toEqual({ kind: 'stored' })

    const results = await Promise.all([store.takeBundles(aci, 1), store.takeBundles(aci, 1)])
    const served = results.map((r) => (r.kind === 'found' ? r.devices[0]?.preKey?.keyId : undefined))
    const pqServed = results.map((r) => (r.kind === 'found' ? r.devices[0]?.pqPreKey.keyId : undefined))
    // Which caller gets which key is a race; that they differ is not.
    expect(new Set(served)).toEqual(new Set([1, 2]))
    expect(new Set(pqServed)).toEqual(new Set([1, 2]))
    expect(await store.counts(aci, 1)).toEqual({ oneTime: 0, pqOneTime: 0 })
  })

  it('AC2, forced overlap: a fetch while another transaction holds the lowest key takes the next one without waiting', async () => {
    const { aci, identityKey } = await account()
    await store.setKeys(aci, 1, upload(identityKey, { oneTimePreKeys: oneTimes(1, 2) }))
    // Stand-in for a concurrent fetch caught mid-transaction: it has picked key 1 and not committed.
    const other = await pool.connect()
    try {
      await other.query('BEGIN')
      await other.query('SELECT key_id FROM one_time_prekeys WHERE aci = $1 AND key_id = 1 FOR UPDATE', [aci])
      // Without SKIP LOCKED this take blocks on key 1 until the other side commits; bound it and name the hang.
      let timer: NodeJS.Timeout | undefined
      const blocked = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('takeBundles waited on the locked key instead of skipping it')), 5000)
      })
      const taken = await Promise.race([store.takeBundles(aci, 1), blocked]).finally(() => clearTimeout(timer))
      expect(taken.kind === 'found' ? taken.devices[0]?.preKey?.keyId : undefined).toBe(2)
      await other.query('DELETE FROM one_time_prekeys WHERE aci = $1 AND key_id = 1', [aci])
      await other.query('COMMIT')
    } finally {
      await other.query('ROLLBACK').catch(() => undefined)
      other.release()
    }
    expect(await store.counts(aci, 1)).toEqual({ oneTime: 0, pqOneTime: 0 })
  })

  it('pops in key_id order, deleting exactly the served row, and omits preKey once the pool is empty', async () => {
    const { aci, identityKey } = await account()
    const keys = oneTimes(10, 2)
    const lastResort = signed(77, kyber())
    await store.setKeys(aci, 1, upload(identityKey, { oneTimePreKeys: [...keys].reverse(), pqLastResortPreKey: lastResort }))

    const first = await store.takeBundles(aci, 1)
    expect(first.kind).toBe('found')
    if (first.kind !== 'found') return
    expect(first.identityKey.equals(identityKey)).toBe(true)
    expect(first.devices[0]?.preKey?.keyId).toBe(10)
    expect(first.devices[0]?.preKey?.publicKey.equals(keys[0]?.publicKey ?? Buffer.alloc(0))).toBe(true)
    const { rows: left } = await pool.query<{ key_id: number }>('SELECT key_id FROM one_time_prekeys WHERE aci = $1', [aci])
    expect(left.map((r) => r.key_id)).toEqual([11])

    await store.takeBundles(aci, 1)
    const exhausted = await store.takeBundles(aci, 1)
    if (exhausted.kind !== 'found') throw new Error('expected found')
    const device = exhausted.devices[0]
    expect(device).toBeDefined()
    expect(device && 'preKey' in device).toBe(false)
    // No PQ one-time keys were uploaded, so every fetch falls back to the last-resort key, which is never deleted.
    expect(device?.pqPreKey.keyId).toBe(77)
    expect(device?.pqPreKey.signature.equals(lastResort.signature)).toBe(true)
    expect(await rows('pq_last_resort_prekeys', aci)).toBe(1)
  })

  it('serves PQ one-time keys first and the last-resort key once they run out', async () => {
    const { aci, identityKey } = await account()
    await store.setKeys(aci, 1, upload(identityKey, { pqOneTimePreKeys: pqOneTimes(5, 1), pqLastResortPreKey: signed(99, kyber()) }))
    const ids: Array<number | undefined> = []
    for (let i = 0; i < 2; i += 1) {
      const r = await store.takeBundles(aci, 1)
      ids.push(r.kind === 'found' ? r.devices[0]?.pqPreKey.keyId : undefined)
    }
    expect(ids).toEqual([5, 99])
  })

  it('replaces the signed and last-resort prekeys, keeping exactly one of each per device', async () => {
    const { aci, identityKey } = await account()
    await store.setKeys(aci, 1, upload(identityKey))
    await store.setKeys(aci, 1, upload(identityKey, { signedPreKey: signed(2, curve()), pqLastResortPreKey: signed(3, kyber()) }))
    expect(await rows('signed_prekeys', aci)).toBe(1)
    expect(await rows('pq_last_resort_prekeys', aci)).toBe(1)
    const r = await store.takeBundles(aci, 1)
    if (r.kind !== 'found') throw new Error('expected found')
    expect(r.devices[0]?.signedPreKey.keyId).toBe(2)
    expect(r.devices[0]?.pqPreKey.keyId).toBe(3)
  })

  it('AC3: an identity key that differs from the registered one stores nothing', async () => {
    const { aci } = await account()
    const result = await store.setKeys(aci, 1, upload(curve(), { oneTimePreKeys: oneTimes(1, 3), pqOneTimePreKeys: pqOneTimes(1, 3) }))
    expect(result).toEqual({ kind: 'identity-mismatch' })
    expect(await allKeyRows(aci)).toBe(0)
  })

  it('refuses a batch that would take a pool past the cap, storing nothing, and counts re-sent key ids once', async () => {
    const { aci, identityKey } = await account()
    expect(await store.setKeys(aci, 1, upload(identityKey, { oneTimePreKeys: oneTimes(1, 90) }))).toEqual({ kind: 'stored' })
    const signedBefore = await pool.query('SELECT key_id FROM signed_prekeys WHERE aci = $1', [aci])

    const over = await store.setKeys(aci, 1, upload(identityKey, { signedPreKey: signed(9, curve()), oneTimePreKeys: oneTimes(1000, 11) }))
    expect(over).toEqual({ kind: 'pool-full', pool: 'oneTime', stored: 90 })
    expect(await store.counts(aci, 1)).toEqual({ oneTime: 90, pqOneTime: 0 })
    // The refused upload's signed prekey was not stored either.
    expect((await pool.query('SELECT key_id FROM signed_prekeys WHERE aci = $1', [aci])).rows).toEqual(signedBefore.rows)

    const pqOver = await store.setKeys(aci, 1, upload(identityKey, { pqOneTimePreKeys: pqOneTimes(1, ONE_TIME_POOL_CAP + 1) }))
    expect(pqOver).toEqual({ kind: 'pool-full', pool: 'pqOneTime', stored: 0 })

    // Re-sending 10 stored ids plus 10 new ones lands exactly on the cap.
    expect(await store.setKeys(aci, 1, upload(identityKey, { oneTimePreKeys: oneTimes(81, 20) }))).toEqual({ kind: 'stored' })
    expect(await store.counts(aci, 1)).toEqual({ oneTime: ONE_TIME_POOL_CAP, pqOneTime: 0 })
  })

  it("expands '*' to every device with keys, in device order, and is not-found for unknown accounts and devices", async () => {
    const { aci, identityKey } = await account([1, 2, 3])
    await store.setKeys(aci, 3, upload(identityKey))
    await store.setKeys(aci, 1, upload(identityKey))
    // Device 2 never uploaded: it has no bundle to offer.
    const all = await store.takeBundles(aci, '*')
    if (all.kind !== 'found') throw new Error('expected found')
    expect(all.devices.map((d) => [d.deviceId, d.registrationId])).toEqual([[1, 1001], [3, 1003]])

    expect(await store.takeBundles(aci, 2)).toEqual({ kind: 'not-found' })
    expect(await store.takeBundles(aci, 9)).toEqual({ kind: 'not-found' })
    expect(await store.takeBundles(randomUUID(), '*')).toEqual({ kind: 'not-found' })
  })
})
