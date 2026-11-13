import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { withTransaction } from '../db/pool.js'
import { ENVELOPE_TYPES, ENVELOPE_TYPE_CODES, envelopeTypeOf } from './envelope-type.js'
import type { EnvelopeType } from './envelope-type.js'

/** How long an undelivered envelope is kept: expires_at = server timestamp + 30 days (ticket MSGR-1.6). */
export const MESSAGE_TTL_DAYS = 30

/** How long a story envelope is kept: expires_at = server timestamp + 24 hours, every other type MESSAGE_TTL_DAYS (MSGR-23.1-SERVER). */
export const STORY_TTL_HOURS = 24

/** Most pending envelopes kept per recipient device; past it the oldest are dropped (ticket MSGR-1.6). */
export const MAILBOX_CAP = 10_000

/**
 * Rows of mailbox_lock_slots (migrations/0015, a power of 2): a recipient
 * mailbox's lock is the row slot = hashtext(aci) & (MAILBOX_LOCK_SLOTS - 1).
 * Two acis in one slot merely serialize; mutual exclusion per mailbox holds.
 *
 * Row locks, not advisory locks (MSGR-11.11): a row lock is kept in the tuple
 * header, not in Postgres' shared lock table (about max_locks_per_transaction
 * x max_connections entries, 6,400 on stock settings), so a 1,000-member group
 * send takes one slot per member without exhausting that table. The bucketed
 * advisory class this replaces (7_340_105, 64 keys) bounded the table use but
 * let a large group send hold nearly every bucket until commit, stalling
 * unrelated 1:1 sends; with 65,536 slots a send stalls only the 1:1 sends to
 * its own members' mailboxes (and the rare slot collision).
 *
 * A 1:1 batch locks one slot; a group batch (MSGR-6.1,
 * src/groups/group-store.ts) first reads the group and its roster unlocked,
 * then locks the slots of the addressed accounts that are active roster
 * members (never one the request body alone names). Every holder takes its
 * slots in one statement, ascending, before any other row lock, so it cannot
 * deadlock against itself or the other lock orders.
 */
export const MAILBOX_LOCK_SLOTS = 65_536

/**
 * SQL for the mailbox_lock_slots slot of the aci expression `aci` (text). The
 * one definition every holder uses, so a 1:1 send and a group send to one
 * mailbox always collide.
 */
export function mailboxLockSlot(aci: string): string {
  return `(hashtext(${aci}) & ${MAILBOX_LOCK_SLOTS - 1})`
}

/**
 * Lock the mailboxes of `acis` (see MAILBOX_LOCK_SLOTS) on tx until it ends:
 * their distinct slot rows FOR UPDATE, ascending. LockRows runs above the sort
 * and the table is never updated, so the rows are locked in slot order.
 * Nothing is locked for no acis.
 */
export async function lockMailboxes(tx: PoolClient, acis: readonly string[]): Promise<void> {
  const distinct = [...new Set(acis)]
  if (distinct.length === 0) return
  await tx.query(
    `SELECT slot FROM mailbox_lock_slots
     WHERE slot IN (SELECT ${mailboxLockSlot('a')} FROM unnest($1::text[]) AS t (a))
     ORDER BY slot
     FOR UPDATE`,
    [distinct],
  )
}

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

/** One row insertEnvelopes writes: a validated envelope plus the account it is for. */
export interface EnvelopeRow {
  readonly guid: string
  readonly destinationAci: string
  readonly destinationDeviceId: number
  /** messages.type code (envelope-type.ts). */
  readonly type: number
  readonly content: Buffer
}

/** What every row of one insertEnvelopes call shares. */
export interface EnvelopeOrigin {
  readonly sourceAci: string
  readonly sourceDeviceId: number
  readonly clientTimestamp: number
  /** The group the batch was fanned out for (MSGR-6.1); null for 1:1 mail. */
  readonly groupId: string | null
}

/** One mailbox: an (account, device) pair. */
export interface MailboxAddress {
  readonly aci: string
  readonly deviceId: number
}

/** Envelopes dropped from one mailbox (any account) to hold it at MAILBOX_CAP. */
export interface MailboxTrim extends MailboxAddress {
  readonly dropped: number
}

/**
 * Insert every row in one statement. A story row (MSGR-23.1-SERVER) expires
 * exactly STORY_TTL_HOURS after its server timestamp; every other row
 * MESSAGE_TTL_DAYS calendar days after it. Both columns read the statement's
 * one now(), so the expiry is exact. The 1:1 and group (MSGR-6.1) writers
 * share this insert, so both apply the same rule, and the sweep and the
 * expires_at > now() reads need nothing story-specific. The caller holds the
 * mailbox lock of every destination account and has already checked the rows
 * against the device lists.
 */
export async function insertEnvelopes(tx: PoolClient, origin: EnvelopeOrigin, rows: readonly EnvelopeRow[]): Promise<void> {
  await tx.query(
    `INSERT INTO messages (guid, destination_aci, destination_device_id, source_aci, source_device_id,
                           type, content, client_timestamp, group_id, server_timestamp, expires_at)
     SELECT g, a, d, $1, $2, t, c, $3, $4::uuid, now(),
            now() + CASE WHEN t = $11 THEN make_interval(hours => $12) ELSE make_interval(days => $5) END
     FROM unnest($6::uuid[], $7::uuid[], $8::smallint[], $9::smallint[], $10::bytea[]) AS m (g, a, d, t, c)`,
    [
      origin.sourceAci,
      origin.sourceDeviceId,
      origin.clientTimestamp,
      origin.groupId,
      MESSAGE_TTL_DAYS,
      rows.map((r) => r.guid),
      rows.map((r) => r.destinationAci),
      rows.map((r) => r.destinationDeviceId),
      rows.map((r) => r.type),
      rows.map((r) => r.content),
      ENVELOPE_TYPE_CODES.story,
      STORY_TTL_HOURS,
    ],
  )
}

/**
 * Trim each listed mailbox back to MAILBOX_CAP, oldest first. Per mailbox, so
 * one device's backlog never evicts another's mail; the newest rows (the batch
 * just inserted) rank first, so only older envelopes go. Sorted by (aci, deviceId).
 * Each mailbox is probed on messages_destination_idx, newest first, skipping
 * MAILBOX_CAP rows: cost is bounded by the cap per mailbox, never by the whole
 * backlog, and a mailbox at or under the cap yields nothing to delete.
 */
export async function trimMailboxes(tx: PoolClient, mailboxes: readonly MailboxAddress[]): Promise<MailboxTrim[]> {
  const { rows } = await tx.query<{ destination_aci: string, destination_device_id: number, dropped: number }>(
    `WITH target AS (
       SELECT DISTINCT a, d FROM unnest($1::uuid[], $2::smallint[]) AS t (a, d)
     ), excess AS (
       SELECT x.guid
       FROM target t CROSS JOIN LATERAL (
         SELECT m.guid FROM messages m
         WHERE m.destination_aci = t.a AND m.destination_device_id = t.d
         ORDER BY m.server_timestamp DESC, m.guid DESC
         OFFSET $3
       ) AS x
     ), gone AS (
       DELETE FROM messages m USING excess e
       WHERE m.guid = e.guid
       RETURNING m.destination_aci, m.destination_device_id
     )
     SELECT destination_aci, destination_device_id, count(*)::int AS dropped FROM gone
     GROUP BY destination_aci, destination_device_id ORDER BY destination_aci, destination_device_id`,
    [mailboxes.map((m) => m.aci), mailboxes.map((m) => m.deviceId), MAILBOX_CAP],
  )
  return rows.map((row) => ({ aci: row.destination_aci, deviceId: row.destination_device_id, dropped: row.dropped }))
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
  /**
   * MSGR-6.1: the group this envelope was fanned out for, so the client routes
   * it to that conversation. Absent (not null) on 1:1 mail, so 1:1 frames and
   * GET items keep their exact pre-groups shape.
   */
  readonly groupId?: string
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
    groupId: { type: 'string' },
  },
} as const

interface PendingRow {
  guid: string
  type: number
  source_aci: string | null
  source_device_id: number | null
  client_timestamp: string
  content: Buffer
  group_id: string | null
}

// Only codes this build can name are handed out: a row written by a newer
// build (after a rollback) stays queued for that build instead of wedging the
// drain or going out under an invented type.
const KNOWN_TYPE_CODES = ENVELOPE_TYPES.map((type) => ENVELOPE_TYPE_CODES[type])

// What a deferred push-wake recheck counts as pending (MSGR-5.16-SERVER): a
// queued typing indicator still drains to a live socket, but it alone must
// never turn a stalled-socket or trailing-debounce recheck into a wake.
const WAKEABLE_TYPE_CODES = KNOWN_TYPE_CODES.filter((code) => code !== ENVELOPE_TYPE_CODES.typing)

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
    ...(row.group_id === null ? {} : { groupId: row.group_id }),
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
      await lockMailboxes(tx, [batch.destinationAci])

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
    const rows = batch.messages.map((m) => ({
      guid: randomUUID(),
      destinationAci: batch.destinationAci,
      destinationDeviceId: m.destinationDeviceId,
      type: m.type,
      content: m.content,
    }))
    await insertEnvelopes(
      tx,
      { sourceAci: batch.sourceAci, sourceDeviceId: batch.sourceDeviceId, clientTimestamp: batch.clientTimestamp, groupId: null },
      rows,
    )
    const guids = rows.map((row) => row.guid)
    const trimmed = await trimMailboxes(tx, [...submitted].map((deviceId) => ({ aci: batch.destinationAci, deviceId })))
    const dropped = trimmed.map((row) => ({ destinationDeviceId: row.deviceId, dropped: row.dropped }))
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
      `SELECT guid, type, source_aci, source_device_id, client_timestamp, content, group_id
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
   * Whether deliverable, unexpired mail that warrants a wake remains after a socket's ACK grace (typing indicators
   * never do, MSGR-5.16-SERVER); alertOnly narrows it to message envelopes. Reads metadata only.
   */
  async hasPending(aci: string, deviceId: number, alertOnly = false): Promise<boolean> {
    const { rows } = await this.pool.query<{ pending: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM messages
         WHERE destination_aci = $1 AND destination_device_id = $2 AND expires_at > now()
           AND type = ANY ($3::smallint[])
       ) AS pending`,
      [aci, deviceId, alertOnly ? [ENVELOPE_TYPE_CODES.ciphertext, ENVELOPE_TYPE_CODES.prekey] : WAKEABLE_TYPE_CODES],
    )
    return rows[0]?.pending ?? false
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
