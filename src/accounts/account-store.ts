import { randomBytes, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { hashCode, verifyCode } from '../crypto/code-hash.js'
import { withTransaction } from '../db/pool.js'
import { recordAvatarDeletions } from '../profiles/profile-store.js'
import { claimVerifiedSession, markSessionConsumed, spendSessionAttempt } from '../registration/session-store.js'
import type { ClaimResult } from '../registration/session-store.js'

/** How long a registration lock blocks re-registration after it is set (ticket MSGR-1.4). */
export const REGISTRATION_LOCK_DAYS = 7
/** last_seen_at is written at most once per this many seconds per device (ticket MSGR-1.4). */
export const LAST_SEEN_TOUCH_SECONDS = 60
/** The device a registration creates: the primary is always device 1 (MSGR spec wire contract). */
export const PRIMARY_DEVICE_ID = 1

// pg_advisory_xact_lock class for one number_hash, beside session-store's
// 7_340_101 (number) and 7_340_102 (IP). Registration takes the session row
// lock first, then this one; nothing takes them in the other order.
const LOCK_CLASS_ACCOUNT = 7_340_103

/** One POST /registration, already schema-validated. */
export interface NewRegistration {
  readonly sessionId: string
  /** The client's public identity key (decoded from base64). Public material, never a private key. */
  readonly identityKey: Buffer
  readonly registrationId: number
  /** device.name as the client sent it (e.g. the Android Build.MODEL). */
  readonly deviceName: string
  /** device.password: stored only as its Argon2id hash. */
  readonly devicePassword: string
  /** registrationLock.pin, when the client sent one. */
  readonly pin?: string
}

export type RegisterResult =
  | { readonly kind: 'registered', readonly aci: string, readonly deviceId: number }
  /** The number is locked and no PIN was sent; nothing was changed. */
  | { readonly kind: 'lock-required', readonly timeRemainingMs: number }
  /** The number is locked and the PIN was wrong; one session attempt was spent, nothing else changed. */
  | { readonly kind: 'lock-wrong-pin', readonly timeRemainingMs: number }
  | Exclude<ClaimResult, { readonly kind: 'claimable' }>

/**
 * deleteAccount's outcome: 'not-found' when the account was already gone (a
 * concurrent delete). 'deleted' carries every avatar object key the account
 * owned (MSGR-2.2-SERVER): its profile's avatar plus each issued-but-unclaimed
 * upload, which the caller deletes from the object store after the commit
 * (each also has a deferred re-delete recorded, see deleteAccount).
 */
export type DeleteAccountResult =
  | { readonly kind: 'deleted', readonly avatarKeys: readonly string[] }
  | { readonly kind: 'not-found' }

export type DeviceCheck ={ readonly kind: 'ok' } | { readonly kind: 'unauthorized' }

/** The config the store needs: the Argon2id cost for device passwords and PINs. */
export interface AccountStoreOptions {
  readonly argon2MemoryKib: number
}

interface AccountRow {
  aci: string
  registration_lock_hash: string | null
  lock_remaining_ms: number | null
}

/**
 * Accounts, devices and registration locks in Postgres. Device passwords and
 * lock PINs are stored only as Argon2id hashes and checked with the library's
 * constant-time verify. Like the session store, every time comparison uses
 * the database clock (now()), so tests move time by updating rows.
 */
export class AccountStore {
  private dummy: Promise<string> | undefined

  constructor(
    private readonly pool: Pool,
    private readonly options: AccountStoreOptions,
  ) {}

  /**
   * POST /registration in one transaction: claim the verified session, then
   * create the account for its number_hash or re-register the existing one.
   *
   * A registration lock younger than REGISTRATION_LOCK_DAYS refuses without a
   * correct PIN and changes nothing but (for a wrong PIN) the session's
   * attempt count, so the same session can be retried with the PIN — and PIN
   * guesses spend the session's verify budget instead of being free.
   *
   * Re-registration keeps the aci but deletes every device (their prekeys go
   * with them via ON DELETE CASCADE) and every envelope queued for the
   * account (messages has no foreign key, so that delete is explicit): the old
   * devices are no longer trusted. A lock opened with its PIN survives; an
   * expired one is cleared, since the new holder of the number never knew it.
   */
  async register(input: NewRegistration): Promise<RegisterResult> {
    // Refuse an unusable session (unknown, spent, burned, unverified) before
    // any Argon2id work, so a random or replayed sessionId costs one indexed
    // read, not a memory-hard hash. A short transaction of its own: the row
    // lock is released before hashing. The claim below stays authoritative.
    const precheck = await withTransaction(this.pool, async (tx) => claimVerifiedSession(tx, input.sessionId))
    if (precheck.kind !== 'claimable') return precheck
    // Hash before taking the claim's lock: Argon2id is the slow part and needs none.
    const passwordHash = await hashCode(input.devicePassword, this.options.argon2MemoryKib)
    return withTransaction(this.pool, async (tx) => {
      const claim = await claimVerifiedSession(tx, input.sessionId)
      if (claim.kind !== 'claimable') return claim

      // Serializes two sessions for one number that both reach this point;
      // without it a brand-new number would race two INSERTs into a 500.
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_ACCOUNT, claim.numberHash.toString('hex')])
      const { rows } = await tx.query<AccountRow>(
        `SELECT aci, registration_lock_hash,
                CASE WHEN registration_lock_hash IS NULL THEN NULL
                     ELSE ceil(extract(epoch FROM registration_lock_at + make_interval(days => $2) - now()) * 1000)::int
                END AS lock_remaining_ms
         FROM accounts
         WHERE number_hash = $1
         FOR UPDATE`,
        [claim.numberHash, REGISTRATION_LOCK_DAYS],
      )
      const existing = rows[0]

      let keepLock = false
      if (existing?.registration_lock_hash != null && existing.lock_remaining_ms !== null && existing.lock_remaining_ms > 0) {
        const timeRemainingMs = existing.lock_remaining_ms
        if (input.pin === undefined) return { kind: 'lock-required', timeRemainingMs }
        if (!(await verifyCode(input.pin, existing.registration_lock_hash))) {
          await spendSessionAttempt(tx, input.sessionId)
          return { kind: 'lock-wrong-pin', timeRemainingMs }
        }
        keepLock = true
      }

      let aci: string
      if (existing === undefined) {
        aci = randomUUID()
        await tx.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, claim.numberHash])
      } else {
        aci = existing.aci
        await tx.query('DELETE FROM devices WHERE aci = $1', [aci])
        await tx.query('DELETE FROM messages WHERE destination_aci = $1', [aci])
        if (!keepLock) {
          await tx.query('UPDATE accounts SET registration_lock_hash = NULL, registration_lock_at = NULL WHERE aci = $1', [aci])
        }
      }

      await tx.query(
        `INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2)
         ON CONFLICT (aci) DO UPDATE SET public_key = EXCLUDED.public_key`,
        [aci, input.identityKey],
      )
      // name_ciphertext holds whatever bytes the client sent as device.name;
      // the server never interprets them.
      await tx.query(
        `INSERT INTO devices (aci, device_id, name_ciphertext, password_hash, registration_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [aci, PRIMARY_DEVICE_ID, Buffer.from(input.deviceName, 'utf8'), passwordHash, input.registrationId],
      )
      await markSessionConsumed(tx, input.sessionId)
      return { kind: 'registered', aci, deviceId: PRIMARY_DEVICE_ID }
    })
  }

  /**
   * DELETE /v1/accounts/me (MSGR-2.10): erase every server record of the
   * account in one transaction. Deleting the accounts row cascades to its
   * devices (and through them every prekey table and push_tokens), its
   * identity key, its username reservation, its profile and its unclaimed
   * avatar uploads (MSGR-2.2-SERVER, whose object keys are read first and
   * returned: the object store is outside this transaction, and each gets a
   * deferred re-delete row in avatar_deletions, which has no foreign key and
   * so outlives the cascade, because an upload URL for it may still be live
   * and re-create the object after the caller deletes it); the username and its hash are
   * columns of that row, and so is the UNIQUE number_hash, which is therefore
   * free for an immediate re-registration (as a fresh aci). messages has no
   * foreign key, so every envelope queued FOR the account is deleted
   * explicitly; envelopes it sent to others stay, like on re-registration.
   * Blocks (MSGR-2.5) go in both directions: those the account holds cascade
   * with the accounts row, those naming it (blocked_aci has no foreign key)
   * are deleted explicitly. A block of this aci committed by another account
   * concurrently, after that delete, can survive; it is inert, because a
   * deleted aci is never issued again. Re-registration keeps the aci and so
   * keeps its blocks, for the new primary device to sync through GET.
   *
   * Lock order copies register()'s re-registration branch (advisory lock on
   * the number_hash, then the accounts row FOR UPDATE), so a concurrent
   * registration of the same number serializes behind this instead of
   * deadlocking. number_hash is read before the lock, so the row is
   * re-checked after it: a concurrent delete makes this one 'not-found'.
   *
   * Group memberships (MSGR-6.1) are deleted explicitly, before the accounts
   * row, and each affected group's revision goes up by one, so the remaining
   * members see the roster change; a group left with no active member is
   * deleted. No deadlock with the group routes (src/groups/group-store.ts):
   * membership writers lock the group row first and lock accounts only for
   * acis not yet on that group's roster, which can never be in this
   * function's group set; a group send locks devices only after the group
   * row, and this function reaches devices (through the accounts cascade)
   * only after its group locks.
   *
   * This is the ONE place account erasure lives: tickets that add per-account
   * rows (profiles MSGR-2.2; blocks MSGR-2.5 and group memberships MSGR-6.1
   * already did) extend this function, inside this transaction.
   *
   * Attachments (MSGR-5.1-SERVER) are dissociated, not deleted: 0013's
   * uploader_aci foreign key is ON DELETE SET NULL, so the DELETE FROM accounts
   * below nulls it in this same transaction, while recipients can still fetch
   * the ciphertext they were sent until the 45-day sweep removes the objects.
   *
   * Secure backups (MSGR-9.1-SERVER) are deliberately left alone: a backup is
   * keyed by a backupId derived from the recovery key and is linked to no
   * account (0016), so a wiped phone can restore it before registering. It
   * ends by a signed DELETE /v1/backups or 180 days without use.
   */
  async deleteAccount(aci: string): Promise<DeleteAccountResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ number_hash: Buffer }>('SELECT number_hash FROM accounts WHERE aci = $1', [aci])
      const numberHash = rows[0]?.number_hash
      if (numberHash === undefined) return { kind: 'not-found' }
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_ACCOUNT, numberHash.toString('hex')])
      const { rows: locked } = await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR UPDATE', [aci])
      if (locked.length === 0) return { kind: 'not-found' }
      // MSGR-6.1: leave every group BEFORE the accounts delete, so each group
      // the account was in moves to a new revision (its other members refetch)
      // rather than losing the row silently to group_members' cascade.
      const { rows: groups } = await tx.query<{ id: string }>(
        'SELECT id FROM groups WHERE id IN (SELECT group_id FROM group_members WHERE aci = $1) ORDER BY id FOR UPDATE',
        [aci],
      )
      if (groups.length > 0) {
        const ids = groups.map((g) => g.id)
        // Re-checked under the group locks: a PATCH that removed the account
        // while this waited has already moved that group's revision.
        await tx.query(
          `UPDATE groups g SET revision = revision + 1
           WHERE g.id = ANY ($1::uuid[]) AND EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.aci = $2)`,
          [ids, aci],
        )
        await tx.query('DELETE FROM group_members WHERE aci = $1', [aci])
        // A group with no active member left has no one to fan out to or to
        // approve a pending join: it goes, as when its last member leaves by PATCH.
        await tx.query(
          `DELETE FROM groups g WHERE g.id = ANY ($1::uuid[])
             AND NOT EXISTS (SELECT 1 FROM group_members m WHERE m.group_id = g.id AND m.role <> 'pending')`,
          [ids],
        )
      }
      // Stable under the FOR UPDATE above: a profile write or an upload-url
      // issue locks this accounts row first (ProfileStore.upsertProfile,
      // issueAvatarUpload), so none can add or swap a key in between. A sweep
      // may remove an expired upload row concurrently; it deletes that object
      // itself, and deleting it twice is harmless.
      const { rows: avatars } = await tx.query<{ avatar_key: string }>(
        `SELECT avatar_key FROM profiles WHERE aci = $1 AND avatar_key IS NOT NULL
         UNION
         SELECT avatar_key FROM avatar_uploads WHERE aci = $1`,
        [aci],
      )
      const avatarKeys = avatars.map((row) => row.avatar_key).sort()
      await recordAvatarDeletions(tx, avatarKeys)
      await tx.query('DELETE FROM accounts WHERE aci = $1', [aci])
      await tx.query('DELETE FROM messages WHERE destination_aci = $1', [aci])
      // MSGR-2.5: blocks the account HOLDS went with the accounts row (0011's
      // cascade); blocks NAMING it have no foreign key, so they go here.
      await tx.query('DELETE FROM blocks WHERE blocked_aci = $1', [aci])
      return { kind: 'deleted', avatarKeys }
    })
  }

  /** Set (or replace) the account's registration lock; its 7-day clock starts now. False when the account is gone. */
  async setLock(aci: string, pin: string): Promise<boolean> {
    const lockHash = await hashCode(pin, this.options.argon2MemoryKib)
    const { rowCount } = await this.pool.query(
      'UPDATE accounts SET registration_lock_hash = $2, registration_lock_at = now() WHERE aci = $1',
      [aci, lockHash],
    )
    return rowCount === 1
  }

  /** Remove the account's registration lock. False when the account is gone. */
  async clearLock(aci: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE accounts SET registration_lock_hash = NULL, registration_lock_at = NULL WHERE aci = $1',
      [aci],
    )
    return rowCount === 1
  }

  /**
   * Set whether the account can be found by its number_hash through
   * POST /v1/discovery/numbers (MSGR-2.3-SERVER). The 0001 column defaults to
   * true, so an account that never called this is discoverable. False when
   * the account is gone.
   */
  async setDiscoverability(aci: string, byNumber: boolean): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      'UPDATE accounts SET discoverable_by_number = $2 WHERE aci = $1',
      [aci, byNumber],
    )
    return rowCount === 1
  }

  /**
   * Check a device credential. An unknown account or device is verified
   * against a dummy hash of the same Argon2id cost, so it takes the same time
   * as a wrong password and the two cannot be told apart by latency.
   */
  async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
    const { rows } = await this.pool.query<{ password_hash: string }>(
      'SELECT password_hash FROM devices WHERE aci = $1 AND device_id = $2',
      [aci, deviceId],
    )
    const stored = rows[0]?.password_hash
    const matches = await verifyCode(password, stored ?? (await this.dummyHash()))
    return stored !== undefined && matches ? { kind: 'ok' } : { kind: 'unauthorized' }
  }

  /**
   * Record that a device was seen, at most once per LAST_SEEN_TOUCH_SECONDS:
   * the throttle lives in the UPDATE's WHERE clause (database clock), so a
   * busy device costs one write a minute, not one per request. Returns
   * whether the row was written.
   */
  async touchLastSeen(aci: string, deviceId: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE devices SET last_seen_at = now()
       WHERE aci = $1 AND device_id = $2 AND last_seen_at <= now() - make_interval(secs => $3)`,
      [aci, deviceId, LAST_SEEN_TOUCH_SECONDS],
    )
    return rowCount === 1
  }

  // A hash of a random secret nobody holds, minted once at the configured cost.
  private dummyHash(): Promise<string> {
    this.dummy ??= hashCode(randomBytes(32).toString('base64'), this.options.argon2MemoryKib)
    return this.dummy
  }
}
