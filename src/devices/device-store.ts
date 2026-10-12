import { createHash, randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import { hashCode } from '../crypto/code-hash.js'
import { withTransaction } from '../db/pool.js'

/** Most devices one account may hold, the primary included (ticket MSGR-7.1-SERVER). */
export const MAX_DEVICES = 5
/** Random bytes in a link code; base64url-encoded it is LINK_CODE_LENGTH characters. */
export const LINK_CODE_BYTES = 32
/** Characters in a link code on the wire (unpadded base64url of LINK_CODE_BYTES). */
export const LINK_CODE_LENGTH = 43
/** How long a minted link code can be spent: provisioning is one sitting with both devices in hand. */
export const LINK_CODE_TTL_MINUTES = 10

// pg_advisory_xact_lock class for one account's device set, beside migrate's
// 7_340_001, session-store's 7_340_101/102, account-store's 7_340_103,
// key-store's and username-store's 7_340_104 (7_340_105, the retired mailbox
// class, is no longer taken: mailboxes lock mailbox_lock_slots rows).
// Link and unlink take it alone (no other advisory lock is held while it is),
// so it cannot deadlock against those; it is what makes the MAX_DEVICES count
// and the insert one atomic step when two new devices link at once.
const LOCK_CLASS_DEVICES = 7_340_106

/** One PUT /devices/link, already schema-validated. */
export interface NewLinkedDevice {
  /** The one-time code the primary minted; looked up by its SHA-256 only. */
  readonly linkCode: string
  readonly registrationId: number
  /** device.name as the client sent it; stored as bytes, never interpreted. */
  readonly deviceName: string
  /** device.password: stored only as its Argon2id hash. */
  readonly devicePassword: string
}

export type LinkResult =
  | { readonly kind: 'linked', readonly aci: string, readonly deviceId: number }
  /** No code with that hash exists (never minted, or voided by re-registration). */
  | { readonly kind: 'not-found' }
  /** The code already linked a device. */
  | { readonly kind: 'used' }
  /** The code outlived LINK_CODE_TTL_MINUTES unspent. */
  | { readonly kind: 'expired' }
  /** The account already holds MAX_DEVICES devices; the code stays unspent. */
  | { readonly kind: 'device-limit' }

export type UnlinkResult = { readonly kind: 'unlinked' } | { readonly kind: 'not-found' }

/** One row of GET /devices. */
export interface DeviceInfo {
  readonly deviceId: number
  /** The bytes the client sent as device.name, read back as UTF-8; null when none were stored. */
  readonly name: string | null
  /** Millisecond epochs. */
  readonly created: number
  readonly lastSeen: number
}

/** The config the store needs: the Argon2id cost for device passwords. */
export interface DeviceStoreOptions {
  readonly argon2MemoryKib: number
}

interface CodeRow {
  aci: string
  used: boolean
  expired: boolean
}

interface DeviceRow {
  device_id: number
  name_ciphertext: Buffer | null
  created_ms: string
  last_seen_ms: string
}

function codeHash(code: string): Buffer {
  return createHash('sha256').update(code, 'utf8').digest()
}

function codeState(row: CodeRow | undefined): LinkResult | undefined {
  if (row === undefined) return { kind: 'not-found' }
  if (row.used) return { kind: 'used' }
  if (row.expired) return { kind: 'expired' }
  return undefined
}

/**
 * Linked devices in Postgres (MSGR-7.1): one-time link codes, linking a new
 * device under the MAX_DEVICES cap, listing and unlinking. Like the other
 * stores, every time comparison uses the database clock (now()), so tests
 * move time by updating rows.
 */
export class DeviceStore {
  constructor(
    private readonly pool: Pool,
    private readonly options: DeviceStoreOptions,
  ) {}

  /**
   * Mint a link code for the calling (primary) device. Only its SHA-256 is
   * stored; the code itself is returned once and never kept.
   */
  async mintLinkCode(aci: string, mintedBy: number): Promise<string> {
    const code = randomBytes(LINK_CODE_BYTES).toString('base64url')
    await this.pool.query(
      `INSERT INTO link_codes (code_hash, aci, minted_by, expires_at)
       VALUES ($1, $2, $3, now() + make_interval(mins => $4))`,
      [codeHash(code), aci, mintedBy, LINK_CODE_TTL_MINUTES],
    )
    return code
  }

  /**
   * PUT /devices/link: spend the code and create the lowest free device id in
   * 2..MAX_DEVICES with its own Argon2id password hash and registration id,
   * in one transaction. A refused link (limit, used, expired) changes nothing.
   */
  async link(input: NewLinkedDevice): Promise<LinkResult> {
    const hash = codeHash(input.linkCode)
    // Refuse an unusable code with one indexed read before any Argon2id work,
    // so a random or replayed code costs no memory-hard hash. The locked
    // re-read below stays authoritative.
    const precheck = codeState(await this.readCode(hash))
    if (precheck !== undefined) return precheck
    const passwordHash = await hashCode(input.devicePassword, this.options.argon2MemoryKib)
    return withTransaction(this.pool, async (tx) => {
      // The account row first, FOR SHARE, the order re-registration takes its
      // locks in (accounts FOR UPDATE, then DELETE devices, which cascades to
      // link_codes): a racing re-registration finishes first and this link then
      // finds its code voided, instead of the two deadlocking.
      const { rows: owner } = await tx.query<{ aci: string }>('SELECT aci FROM link_codes WHERE code_hash = $1', [hash])
      const ownerAci = owner[0]?.aci
      if (ownerAci === undefined) return { kind: 'not-found' }
      await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR SHARE', [ownerAci])
      const { rows } = await tx.query<CodeRow>(
        `SELECT aci, used_at IS NOT NULL AS used, expires_at <= now() AS expired
         FROM link_codes WHERE code_hash = $1 FOR UPDATE`,
        [hash],
      )
      const row = rows[0]
      const refused = codeState(row)
      if (refused !== undefined || row === undefined) return refused ?? { kind: 'not-found' }

      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_DEVICES, row.aci])
      const { rows: devices } = await tx.query<{ device_id: number }>(
        'SELECT device_id FROM devices WHERE aci = $1',
        [row.aci],
      )
      if (devices.length >= MAX_DEVICES) return { kind: 'device-limit' }
      const taken = new Set(devices.map((d) => d.device_id))
      let deviceId = PRIMARY_DEVICE_ID + 1
      while (taken.has(deviceId)) deviceId += 1
      // Unreachable while ids stay within 1..MAX_DEVICES; a row outside it is a bug, so throw (500), never mint id 6.
      if (deviceId > MAX_DEVICES) throw new Error('no free device id below MAX_DEVICES despite the count check')

      // messages has no foreign key: mail left for an earlier holder of this
      // device id must never be handed to the new device.
      await tx.query('DELETE FROM messages WHERE destination_aci = $1 AND destination_device_id = $2', [row.aci, deviceId])
      await tx.query(
        `INSERT INTO devices (aci, device_id, name_ciphertext, password_hash, registration_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [row.aci, deviceId, Buffer.from(input.deviceName, 'utf8'), passwordHash, input.registrationId],
      )
      await tx.query('UPDATE link_codes SET used_at = now() WHERE code_hash = $1', [hash])
      return { kind: 'linked', aci: row.aci, deviceId }
    })
  }

  /** Every device of the account, primary first. */
  async listDevices(aci: string): Promise<DeviceInfo[]> {
    const { rows } = await this.pool.query<DeviceRow>(
      `SELECT device_id, name_ciphertext,
              floor(extract(epoch FROM created_at) * 1000)::bigint AS created_ms,
              floor(extract(epoch FROM last_seen_at) * 1000)::bigint AS last_seen_ms
       FROM devices WHERE aci = $1 ORDER BY device_id`,
      [aci],
    )
    return rows.map((row) => ({
      deviceId: row.device_id,
      name: row.name_ciphertext === null ? null : row.name_ciphertext.toString('utf8'),
      // bigint arrives as a string; epoch milliseconds are safe integers.
      created: Number(row.created_ms),
      lastSeen: Number(row.last_seen_ms),
    }))
  }

  /**
   * Unlink one non-primary device: its prekeys and push token go with the row
   * (ON DELETE CASCADE) and its pending mail is deleted explicitly (messages
   * has no foreign key), in one transaction. The primary is never unlinked
   * here — re-registration is the only way device 1 goes.
   */
  async unlinkDevice(aci: string, deviceId: number): Promise<UnlinkResult> {
    if (deviceId === PRIMARY_DEVICE_ID) return { kind: 'not-found' }
    return withTransaction(this.pool, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_DEVICES, aci])
      const { rowCount } = await tx.query('DELETE FROM devices WHERE aci = $1 AND device_id = $2', [aci, deviceId])
      if (rowCount !== 1) return { kind: 'not-found' }
      await tx.query('DELETE FROM messages WHERE destination_aci = $1 AND destination_device_id = $2', [aci, deviceId])
      return { kind: 'unlinked' }
    })
  }

  private async readCode(hash: Buffer): Promise<CodeRow | undefined> {
    const { rows } = await this.pool.query<CodeRow>(
      `SELECT aci, used_at IS NOT NULL AS used, expires_at <= now() AS expired
       FROM link_codes WHERE code_hash = $1`,
      [hash],
    )
    return rows[0]
  }
}
