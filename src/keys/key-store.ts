import type { Pool, PoolClient } from 'pg'
import { withTransaction } from '../db/pool.js'

/** Most one-time prekeys stored per device per kind (classic and PQ counted apart) (ticket MSGR-1.5). */
export const ONE_TIME_POOL_CAP = 100

// pg_advisory_xact_lock class for one device's prekey upload, beside
// session-store's 7_340_101/7_340_102 and account-store's 7_340_103. Taken
// alone (no other advisory lock is held while it is), so it cannot deadlock.
const LOCK_CLASS_KEYS = 7_340_104

/** A one-time prekey: public key only (the client signs nothing for these). */
export interface OneTimeKey {
  readonly keyId: number
  /** Public key bytes as libsignal serialises them. Public material, never a private key. */
  readonly publicKey: Buffer
}

/** A prekey carrying the identity key's signature over it; the server stores but never verifies it. */
export interface SignedKey extends OneTimeKey {
  readonly signature: Buffer
}

/** One PUT /keys, already validated (lengths, uniqueness, batch sizes). */
export interface KeyUpload {
  readonly identityKey: Buffer
  readonly signedPreKey: SignedKey
  readonly pqLastResortPreKey: SignedKey
  readonly oneTimePreKeys: readonly OneTimeKey[]
  readonly pqOneTimePreKeys: readonly SignedKey[]
}

/** The two one-time pools, by their wire names in GET /keys/count. */
export type OneTimePool = 'oneTime' | 'pqOneTime'

export type SetKeysResult =
  | { readonly kind: 'stored' }
  /** The uploaded identity key is not the account's registered one; nothing was stored. */
  | { readonly kind: 'identity-mismatch' }
  /** Storing the batch would take a pool past ONE_TIME_POOL_CAP; nothing was stored. */
  | { readonly kind: 'pool-full', readonly pool: OneTimePool, readonly stored: number }

/** The remaining one-time keys of one device, per pool. */
export interface KeyCounts {
  readonly oneTime: number
  readonly pqOneTime: number
}

/** What one device contributes to a fetched bundle. */
export interface DeviceBundle {
  readonly deviceId: number
  readonly registrationId: number
  readonly signedPreKey: SignedKey
  /** A popped one-time prekey; absent once the device's pool is exhausted. */
  readonly preKey?: OneTimeKey
  /** A popped PQ one-time prekey when one is left, else the device's last-resort PQ prekey. */
  readonly pqPreKey: SignedKey
}

export type TakeBundlesResult =
  | { readonly kind: 'found', readonly identityKey: Buffer, readonly devices: readonly DeviceBundle[] }
  /** No such account, no such device, or no requested device has uploaded keys yet. */
  | { readonly kind: 'not-found' }

interface SignedRow {
  key_id: number
  public_key: Buffer
  signature: Buffer
}

interface DeviceRow {
  device_id: number
  registration_id: number
  spk_id: number
  spk_public: Buffer
  spk_signature: Buffer
  lr_id: number
  lr_public: Buffer
  lr_signature: Buffer
}

/**
 * Prekey storage and distribution (X3DH + PQXDH) in Postgres. Every key the
 * server holds is public: identity, signed, last-resort and one-time public
 * keys plus the clients' signatures, which the server never verifies.
 *
 * Each device keeps exactly one signed prekey and one last-resort PQ prekey
 * (an upload replaces them) and up to ONE_TIME_POOL_CAP one-time keys of each
 * kind. A fetch pops one-time keys with DELETE ... RETURNING over a
 * FOR UPDATE SKIP LOCKED pick, so a served key is gone and two concurrent
 * fetches can never be handed the same one.
 */
export class KeyStore {
  constructor(private readonly pool: Pool) {}

  /**
   * PUT /keys for one authenticated device, in one transaction serialised per
   * device: refuse a changed identity key or a pool overflow before any write,
   * so a refused upload stores nothing.
   */
  async setKeys(aci: string, deviceId: number, upload: KeyUpload): Promise<SetKeysResult> {
    return withTransaction(this.pool, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_KEYS, `${aci}.${deviceId}`])

      // Registration always writes the identity key; the insert only covers an
      // account that somehow lacks one, and either way the stored key decides.
      await tx.query('INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2) ON CONFLICT (aci) DO NOTHING', [
        aci,
        upload.identityKey,
      ])
      const { rows: identity } = await tx.query<{ public_key: Buffer }>(
        'SELECT public_key FROM identity_keys WHERE aci = $1 FOR SHARE',
        [aci],
      )
      const registered = identity[0]?.public_key
      if (registered === undefined || !registered.equals(upload.identityKey)) return { kind: 'identity-mismatch' }

      const oneTimeIds = upload.oneTimePreKeys.map((k) => k.keyId)
      const pqIds = upload.pqOneTimePreKeys.map((k) => k.keyId)
      // A key id already stored is replaced, not added, so a retried upload does not count twice.
      const oneTimeKept = await countExcluding(tx, 'one_time_prekeys', aci, deviceId, oneTimeIds)
      if (oneTimeKept + oneTimeIds.length > ONE_TIME_POOL_CAP) {
        return { kind: 'pool-full', pool: 'oneTime', stored: oneTimeKept }
      }
      const pqKept = await countExcluding(tx, 'pq_one_time_prekeys', aci, deviceId, pqIds)
      if (pqKept + pqIds.length > ONE_TIME_POOL_CAP) {
        return { kind: 'pool-full', pool: 'pqOneTime', stored: pqKept }
      }

      await replaceSigned(tx, 'signed_prekeys', aci, deviceId, upload.signedPreKey)
      await replaceSigned(tx, 'pq_last_resort_prekeys', aci, deviceId, upload.pqLastResortPreKey)
      if (oneTimeIds.length > 0) {
        await tx.query(
          `INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key)
           SELECT $1, $2, k, p FROM unnest($3::int[], $4::bytea[]) AS t (k, p)
           ON CONFLICT (aci, device_id, key_id) DO UPDATE SET public_key = EXCLUDED.public_key, created_at = now()`,
          [aci, deviceId, oneTimeIds, upload.oneTimePreKeys.map((k) => k.publicKey)],
        )
      }
      if (pqIds.length > 0) {
        await tx.query(
          `INSERT INTO pq_one_time_prekeys (aci, device_id, key_id, public_key, signature)
           SELECT $1, $2, k, p, s FROM unnest($3::int[], $4::bytea[], $5::bytea[]) AS t (k, p, s)
           ON CONFLICT (aci, device_id, key_id)
           DO UPDATE SET public_key = EXCLUDED.public_key, signature = EXCLUDED.signature, created_at = now()`,
          [aci, deviceId, pqIds, upload.pqOneTimePreKeys.map((k) => k.publicKey), upload.pqOneTimePreKeys.map((k) => k.signature)],
        )
      }
      return { kind: 'stored' }
    })
  }

  /** GET /keys/count: the one-time keys still stored for one device, per pool. */
  async counts(aci: string, deviceId: number): Promise<KeyCounts> {
    const { rows } = await this.pool.query<{ one_time: number, pq_one_time: number }>(
      `SELECT (SELECT count(*)::int FROM one_time_prekeys WHERE aci = $1 AND device_id = $2) AS one_time,
              (SELECT count(*)::int FROM pq_one_time_prekeys WHERE aci = $1 AND device_id = $2) AS pq_one_time`,
      [aci, deviceId],
    )
    return { oneTime: rows[0]?.one_time ?? 0, pqOneTime: rows[0]?.pq_one_time ?? 0 }
  }

  /**
   * GET /keys/{aci}/{deviceId or *}: one bundle per requested device that has
   * uploaded keys, popping its one-time keys in the same transaction. The
   * device listing is ordered by device_id, so a '*' answer is deterministic.
   */
  async takeBundles(aci: string, deviceId: number | '*'): Promise<TakeBundlesResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows: identity } = await tx.query<{ public_key: Buffer }>(
        'SELECT public_key FROM identity_keys WHERE aci = $1',
        [aci],
      )
      const identityKey = identity[0]?.public_key
      if (identityKey === undefined) return { kind: 'not-found' }

      // Inner joins: a device that never uploaded has no bundle to offer.
      const { rows: devices } = await tx.query<DeviceRow>(
        `SELECT d.device_id, d.registration_id,
                s.key_id AS spk_id, s.public_key AS spk_public, s.signature AS spk_signature,
                l.key_id AS lr_id, l.public_key AS lr_public, l.signature AS lr_signature
         FROM devices d
         JOIN signed_prekeys s ON s.aci = d.aci AND s.device_id = d.device_id
         JOIN pq_last_resort_prekeys l ON l.aci = d.aci AND l.device_id = d.device_id
         WHERE d.aci = $1 AND ($2::smallint IS NULL OR d.device_id = $2::smallint)
         ORDER BY d.device_id`,
        [aci, deviceId === '*' ? null : deviceId],
      )
      if (devices.length === 0) return { kind: 'not-found' }

      const bundles: DeviceBundle[] = []
      for (const device of devices) {
        const preKey = await popOneTime(tx, aci, device.device_id)
        const pq = await popPqOneTime(tx, aci, device.device_id)
        bundles.push({
          deviceId: device.device_id,
          registrationId: device.registration_id,
          signedPreKey: { keyId: device.spk_id, publicKey: device.spk_public, signature: device.spk_signature },
          ...(preKey === undefined ? {} : { preKey }),
          pqPreKey: pq ?? { keyId: device.lr_id, publicKey: device.lr_public, signature: device.lr_signature },
        })
      }
      return { kind: 'found', identityKey, devices: bundles }
    })
  }
}

type OneTimeTable = 'one_time_prekeys' | 'pq_one_time_prekeys'

async function countExcluding(
  tx: PoolClient,
  table: OneTimeTable,
  aci: string,
  deviceId: number,
  keyIds: readonly number[],
): Promise<number> {
  const { rows } = await tx.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM ${table} WHERE aci = $1 AND device_id = $2 AND NOT (key_id = ANY ($3::int[]))`,
    [aci, deviceId, keyIds],
  )
  return rows[0]?.n ?? 0
}

// One row per device, so a fetch never has to choose between rotations.
async function replaceSigned(
  tx: PoolClient,
  table: 'signed_prekeys' | 'pq_last_resort_prekeys',
  aci: string,
  deviceId: number,
  key: SignedKey,
): Promise<void> {
  await tx.query(`DELETE FROM ${table} WHERE aci = $1 AND device_id = $2`, [aci, deviceId])
  await tx.query(
    `INSERT INTO ${table} (aci, device_id, key_id, public_key, signature) VALUES ($1, $2, $3, $4, $5)`,
    [aci, deviceId, key.keyId, key.publicKey, key.signature],
  )
}

// SKIP LOCKED: a concurrent fetch that already picked the lowest key leaves it
// locked until it commits; this one takes the next key instead of waiting and
// then finding the first one gone. ORDER BY key_id keeps the pick deterministic.
function popSql(table: OneTimeTable, columns: string): string {
  return `DELETE FROM ${table}
          WHERE (aci, device_id, key_id) IN (
            SELECT aci, device_id, key_id FROM ${table}
            WHERE aci = $1 AND device_id = $2
            ORDER BY key_id
            LIMIT 1
            FOR UPDATE SKIP LOCKED)
          RETURNING ${columns}`
}

async function popOneTime(tx: PoolClient, aci: string, deviceId: number): Promise<OneTimeKey | undefined> {
  const { rows } = await tx.query<{ key_id: number, public_key: Buffer }>(
    popSql('one_time_prekeys', 'key_id, public_key'),
    [aci, deviceId],
  )
  const row = rows[0]
  return row === undefined ? undefined : { keyId: row.key_id, publicKey: row.public_key }
}

async function popPqOneTime(tx: PoolClient, aci: string, deviceId: number): Promise<SignedKey | undefined> {
  const { rows } = await tx.query<SignedRow>(
    popSql('pq_one_time_prekeys', 'key_id, public_key, signature'),
    [aci, deviceId],
  )
  const row = rows[0]
  return row === undefined ? undefined : { keyId: row.key_id, publicKey: row.public_key, signature: row.signature }
}
