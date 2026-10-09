import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { withTransaction } from '../db/pool.js'
import { ENVELOPE_TYPES, ENVELOPE_TYPE_CODES, envelopeTypeOf } from './envelope-type.js'
import type { EnvelopeType } from './envelope-type.js'

/** How long an undelivered envelope is kept: expires_at = server timestamp + 30 days (ticket MSGR-1.6). */
export const MESSAGE_TTL_DAYS = 30

/** Most pending envelopes kept per recipient device; past it the oldest are dropped (ticket MSGR-1.6). */
export const MAILBOX_CAP = 10_000

// pg_advisory_xact_lock class for one recipient account's mailbox, beside
// session-store's 7_340_101/7_340_102, account-store's 7_340_103 and
// key-store's 7_340_104. Taken alone (no other advisory lock is held while it
// is), so it cannot deadlock against those — nor against device-store's
// 7_340_106 (MSGR-7.1 link/unlink), which is also only ever taken alone.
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
  /** The recipient has blocked the sender (MSGR-2.5); nothing was stored, and the route must answer exactly as for 'stored'. */
  | { readonly kind: 'blocked' }

/**
 * One pending envelope as every delivery path hands it out — WebSocket frame,
 * GET /v1/messages item — in the MSGR wire contract's field names:
 * {guid, type, sourceAci, sourceDeviceId, timestamp, content}.
 */
export interface DeliveredEnvelope {
  readonly guid: string
  readonly type: EnvelopeType
  /** The sending account; null only for a row stored without a sender (none are written today). */
  readonly sourceAci: string | null
  readonly sourceDeviceId: number | null
  /** The sender's millisecond-epoch timestamp from PUT /messages. */
  readonly timestamp: number
  /** The client-encrypted bytes, base64; never interpreted. */
  readonly content: string
}

/** A page of one device's pending envelopes, oldest first; more says older-than-the-rest ones remain. */
export interface PendingPage {
  readonly messages: readonly DeliveredEnvelope[]
  readonly more: boolean
}

export type DeleteResult =
  /** The envelope existed in the caller's own mailbox and is gone. */
  | { readonly kind: 'deleted' }
  /** No such envelope for this device: never existed, already acked, swept, or another device's. */
  | { readonly kind: 'not-found' }

/** The JSON schema of one DeliveredEnvelope, shared by GET /v1/messages so the wire shape is pinned in one place. */
export const deliveredEnvelopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['guid', 'type', 'sourceAci', 'sourceDeviceId', 'timestamp', 'content'],
  properties: {
    guid: { type: 'string' },
    type: { type: 'string', enum: [...ENVELOPE_TYPES] },
    sourceAci: { type: ['string', 'null'] },
    sourceDeviceId: { type: ['integer', 'null'] },
    timestamp: { type: 'integer' },
    content: { type: 'string' },
  },
} as const

interface PendingRow {
  guid: string
  type: number
  source_aci: string | null
  source_device_id: number | null
  client_timestamp: string
  content: Buffer
}

// Only codes this build can name are handed out: a row written by a newer
// build (after a rollback) stays queued for that build instead of wedging the
// drain or going out under an invented type.
const KNOWN_TYPE_CODES = ENVELOPE_TYPES.map((type) => ENVELOPE_TYPE_CODES[type])

function toDelivered(row: PendingRow): DeliveredEnvelope {
  const type = envelopeTypeOf(row.type)
  // Unreachable: listPending filters on KNOWN_TYPE_CODES.
  if (type === undefined) throw new Error('pending row carries an unknown envelope type code')
  return {
    guid: row.guid,
    type,
    sourceAci: row.source_aci,
    sourceDeviceId: row.source_device_id,
    // bigint arrives as a string; every stored value is a safe integer (the PUT schema caps it).
    timestamp: Number(row.client_timestamp),
    content: row.content.toString('base64'),
  }
}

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
   *
   * When the recipient has blocked the sender (MSGR-2.5) a batch that passes
   * every check is 'blocked': nothing is inserted and nothing is trimmed. The
   * insert and trim still run and are rolled back (MSGR-11.5), so the
   * database work, and with it the timing, matches a stored batch.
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

      // MSGR-2.5: probed only AFTER the 404/409/410 checks, so a blocked sender
      // gets, for every input, exactly the answer an unblocked one would: a
      // probe before them would answer 200 to a wrong device set, which is
      // itself the tell. The device set this still reveals is public through
      // GET /v1/keys anyway. Read under the mailbox lock already held, taking
      // no lock of its own.
      const blocked = !ownAci && (await tx.query(
        'SELECT 1 FROM blocks WHERE blocker_aci = $1 AND blocked_aci = $2',
        [batch.destinationAci, batch.sourceAci],
      )).rows.length > 0

      if (blocked) {
        // MSGR-11.5: a blocked batch does the same INSERT and MAILBOX_CAP trim
        // a stored one does, inside a savepoint it then rolls back, so the
        // database work — the part of the latency that grows with batch size
        // and the recipient's backlog — matches and timing does not reveal
        // the block. Nothing written survives the rollback, so nothing is
        // stored or trimmed, and the route still notifies and logs nothing.
        await tx.query('SAVEPOINT blocked_batch')
        await this.writeBatch(tx, batch, submitted)
        await tx.query('ROLLBACK TO SAVEPOINT blocked_batch')
        return { kind: 'blocked' }
      }

      const { guids, dropped } = await this.writeBatch(tx, batch, submitted)
      return { kind: 'stored', guids, dropped }
    })
  }

  /**
   * Insert every envelope of an already-checked batch in one INSERT and trim
   * each addressed device back to MAILBOX_CAP, oldest first, on tx. Shared by
   * the stored path and the blocked path's rolled-back savepoint (MSGR-11.5).
   */
  private async writeBatch(
    tx: PoolClient,
    batch: MessageBatch,
    submitted: ReadonlySet<number>,
  ): Promise<{ guids: string[], dropped: DroppedCount[] }> {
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
    return { guids, dropped }
  }

  /**
   * GET /v1/messages and WebSocket drain (MSGR-1.7): up to limit of one
   * device's pending envelopes, oldest first by server timestamp with guid as
   * the tiebreak (the trim query's order, served by messages_destination_idx).
   * Rows already expired are not handed out even before the sweep removes
   * them. exclude skips guids the caller already has in flight on a socket.
   */
  async listPending(aci: string, deviceId: number, limit: number, exclude: readonly string[] = []): Promise<PendingPage> {
    const { rows } = await this.pool.query<PendingRow>(
      `SELECT guid, type, source_aci, source_device_id, client_timestamp, content
       FROM messages
       WHERE destination_aci = $1 AND destination_device_id = $2 AND expires_at > now()
         AND type = ANY ($3::smallint[]) AND NOT (guid = ANY ($4::uuid[]))
       ORDER BY server_timestamp, guid
       LIMIT $5`,
      [aci, deviceId, KNOWN_TYPE_CODES, exclude, limit + 1],
    )
    return { messages: rows.slice(0, limit).map(toDelivered), more: rows.length > limit }
  }

  /**
   * Ack one envelope (WebSocket {ack} or DELETE /v1/messages/:guid). Scoped to
   * the authenticated device's own mailbox, so one device can never delete
   * another's envelope; a guid that is unknown, already acked or swept is
   * not-found.
   */
  async deleteByGuid(guid: string, aci: string, deviceId: number): Promise<DeleteResult> {
    const { rowCount } = await this.pool.query(
      'DELETE FROM messages WHERE guid = $1 AND destination_aci = $2 AND destination_device_id = $3',
      [guid, aci, deviceId],
    )
    return rowCount === 1 ? { kind: 'deleted' } : { kind: 'not-found' }
  }
}
