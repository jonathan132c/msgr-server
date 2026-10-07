import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { withTransaction } from '../db/pool.js'

/** How long an undelivered envelope is kept: expires_at = server timestamp + 30 days (ticket MSGR-1.6). */
export const MESSAGE_TTL_DAYS = 30

/** Most pending envelopes kept per recipient device; past it the oldest are dropped (ticket MSGR-1.6). */
export const MAILBOX_CAP = 10_000

// pg_advisory_xact_lock class for one recipient account's mailbox, beside
// session-store's 7_340_101/7_340_102, account-store's 7_340_103 and
// key-store's 7_340_104. Taken alone (no other advisory lock is held while it
// is), so it cannot deadlock against those.
const LOCK_CLASS_MAILBOX = 7_340_105

/** One envelope of a batch, already validated (decoded content, known type code, unique device). */
export interface OutgoingEnvelope {
  readonly destinationDeviceId: number
  readonly destinationRegistrationId: number
  /** messages.type code (envelope-type.ts). */
  readonly type: number
  /** Client-encrypted bytes; opaque to the server. */
  readonly content: Buffer
}

/** One PUT /messages/{aci}: the sender comes from device auth, never from the body. */
export interface MessageBatch {
  readonly destinationAci: string
  readonly sourceAci: string
  readonly sourceDeviceId: number
  /** The sender's millisecond-epoch timestamp from the body. */
  readonly clientTimestamp: number
  readonly messages: readonly OutgoingEnvelope[]
}

/** Envelopes dropped from one device's mailbox to hold it at MAILBOX_CAP. */
export interface DroppedCount {
  readonly destinationDeviceId: number
  readonly dropped: number
}

export type StoreBatchResult =
  /** One row per envelope, committed. guids follow the batch order. */
  | { readonly kind: 'stored', readonly guids: readonly string[], readonly dropped: readonly DroppedCount[] }
  /** No account has that aci; nothing was stored. */
  | { readonly kind: 'unknown-recipient' }
  /** The batch's device set is not the recipient's live set; nothing was stored. Both lists ascending. */
  | { readonly kind: 'device-mismatch', readonly missingDevices: readonly number[], readonly extraDevices: readonly number[] }
  /** Every device is addressed, but these registration ids are out of date; nothing was stored. Ascending. */
  | { readonly kind: 'stale-devices', readonly staleDevices: readonly number[] }

interface DeviceRow {
  device_id: number
  registration_id: number
}

/**
 * The ciphertext mailbox in Postgres. Content is stored as the client sent it
 * and never interpreted; the store only checks the batch against the
 * recipient's device list, writes the batch in one transaction, and keeps
 * each device's backlog at MAILBOX_CAP.
 */
export class MessageStore {
  constructor(private readonly pool: Pool) {}

  /**
   * PUT /messages/{aci}: serialised per recipient account, check the batch
   * addresses exactly the live devices (missing/extra wins over stale), then
   * insert every envelope in one INSERT and trim each addressed device back to
   * MAILBOX_CAP, oldest first. A refused batch writes nothing.
   *
   * When the sender writes to its own aci (own-device sync fan-out), its own
   * device is not expected: addressing it counts as an extra device.
   */
  async storeBatch(batch: MessageBatch): Promise<StoreBatchResult> {
    return withTransaction(this.pool, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_MAILBOX, batch.destinationAci])

      // FOR SHARE on the account and its devices, in that order — the order
      // re-registration takes them in (accounts FOR UPDATE, then DELETE devices,
      // then DELETE messages) — so a concurrent re-registration waits for this
      // batch, or this batch sees its result, and the two never deadlock.
      const { rows: account } = await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR SHARE', [batch.destinationAci])
      if (account.length === 0) return { kind: 'unknown-recipient' }
      const { rows: devices } = await tx.query<DeviceRow>(
        'SELECT device_id, registration_id FROM devices WHERE aci = $1 ORDER BY device_id FOR SHARE',
        [batch.destinationAci],
      )

      const ownAci = batch.destinationAci === batch.sourceAci
      const expected = new Map<number, number>()
      for (const device of devices) {
        if (ownAci && device.device_id === batch.sourceDeviceId) continue
        expected.set(device.device_id, device.registration_id)
      }
      const submitted = new Set(batch.messages.map((m) => m.destinationDeviceId))
      const missingDevices = [...expected.keys()].filter((id) => !submitted.has(id))
      const extraDevices = [...submitted].filter((id) => !expected.has(id)).sort((a, b) => a - b)
      if (missingDevices.length > 0 || extraDevices.length > 0) {
        return { kind: 'device-mismatch', missingDevices, extraDevices }
      }
      const staleDevices = batch.messages
        .filter((m) => expected.get(m.destinationDeviceId) !== m.destinationRegistrationId)
        .map((m) => m.destinationDeviceId)
        .sort((a, b) => a - b)
      if (staleDevices.length > 0) return { kind: 'stale-devices', staleDevices }

      const guids = batch.messages.map(() => randomUUID())
      await tx.query(
        `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id,
                               type, content, client_timestamp, server_timestamp, expires_at)
         SELECT g, $1, d, $2, $3, t, c, $4, now(), now() + make_interval(days => $5)
         FROM unnest($6::uuid[], $7::smallint[], $8::smallint[], $9::bytea[]) AS m (g, d, t, c)`,
        [
          batch.destinationAci,
          batch.sourceAci,
          batch.sourceDeviceId,
          batch.clientTimestamp,
          MESSAGE_TTL_DAYS,
          guids,
          batch.messages.map((m) => m.destinationDeviceId),
          batch.messages.map((m) => m.type),
          batch.messages.map((m) => m.content),
        ],
      )

      // Per device, so one device's backlog never evicts another's mail; the
      // newest rows of this batch rank first, so only older envelopes go.
      const { rows: trimmed } = await tx.query<{ destination_device_id: number, dropped: number }>(
        `WITH ranked AS (
           SELECT guid, destination_device_id,
                  row_number() OVER (PARTITION BY destination_device_id ORDER BY server_timestamp DESC, guid DESC) AS rn
           FROM messages
           WHERE destination_aci = $1 AND destination_device_id = ANY ($2::smallint[])
         ), gone AS (
           DELETE FROM messages m USING ranked r
           WHERE m.guid = r.guid AND r.rn > $3
           RETURNING m.destination_device_id
         )
         SELECT destination_device_id, count(*)::int AS dropped FROM gone
         GROUP BY destination_device_id ORDER BY destination_device_id`,
        [batch.destinationAci, [...submitted], MAILBOX_CAP],
      )
      const dropped = trimmed.map((row) => ({ destinationDeviceId: row.destination_device_id, dropped: row.dropped }))
      return { kind: 'stored', guids, dropped }
    })
  }
}
