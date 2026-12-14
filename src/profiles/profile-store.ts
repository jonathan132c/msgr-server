import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { withTransaction } from '../db/pool.js'
import { AVATAR_UPLOAD_URL_TTL_SECONDS } from './object-store.js'

/**
 * How long an issued avatar key stays claimable by PUT /v1/profile: twice the
 * upload URL's life, so an upload started just before the URL expired still
 * has time to finish and be claimed. Past it the key is swept and its object
 * deleted; no upload can land after that, because the URL died first.
 */
export const AVATAR_UPLOAD_CLAIM_SECONDS = AVATAR_UPLOAD_URL_TTL_SECONDS * 2

/** Most issued-but-unclaimed avatar keys one account may hold at once; upload-url answers 429 past it. */
export const AVATAR_MAX_PENDING_UPLOADS = 3

/** Most expired avatar keys one sweep removes, so a single upload-url call does bounded work. */
export const AVATAR_SWEEP_BATCH = 32

/**
 * How long after a key stops being tracked its deferred re-delete waits:
 * AVATAR_UPLOAD_CLAIM_SECONDS, which outlasts any upload URL for the key (it
 * was issued before now, and each URL lives AVATAR_UPLOAD_URL_TTL_SECONDS)
 * with room for clock skew between this server and the object store.
 */
export const AVATAR_DELETION_DELAY_SECONDS = AVATAR_UPLOAD_CLAIM_SECONDS

/**
 * Record a deferred re-delete for each key, inside the caller's transaction.
 * Call it wherever a key's last tracking row goes away (a replaced or removed
 * avatar, account deletion): the caller still deletes the object at once, but
 * an upload URL issued for the key may be live and can re-create the object
 * afterwards, with no row left to find it. The avatar_deletions row (no
 * foreign key, so it survives the account cascade) makes the upload-url sweep
 * delete it again once every such URL is dead. A key already pending keeps
 * the later of the two deadlines.
 */
export async function recordAvatarDeletions(tx: PoolClient, avatarKeys: readonly string[]): Promise<void> {
  for (const avatarKey of avatarKeys) {
    await tx.query(
      `INSERT INTO avatar_deletions (avatar_key, delete_after)
       VALUES ($1, now() + make_interval(secs => $2))
       ON CONFLICT (avatar_key) DO UPDATE SET delete_after = GREATEST(avatar_deletions.delete_after, EXCLUDED.delete_after)`,
      [avatarKey, AVATAR_DELETION_DELAY_SECONDS],
    )
  }
}

/** One PUT /v1/profile write, already decoded and validated. Ciphertexts are opaque bytes the server cannot open. */
export interface ProfileWrite {
  readonly nameCiphertext: Buffer
  readonly aboutCiphertext: Buffer
  /** The avatar object's key, or null for no avatar. */
  readonly avatarKey: string | null
  /**
   * The sealed profile flags blob (MSGR-33.2-SERVER), opaque. null = KEEP the
   * stored value, the opposite of avatarKey (where null removes): a linked
   * device or an older client never writes flags, and must not erase them.
   */
  readonly flagsCiphertext: Buffer | null
}

/** upsertProfile's outcome: the avatar key the write replaced (null when there was none), or 'not-found' when the account is gone. */
export type UpsertProfileResult =
  | { readonly kind: 'saved', readonly previousAvatarKey: string | null }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'avatar-not-issued' }

/** issueAvatarUpload's outcome: 'too-many-pending' when the account already holds AVATAR_MAX_PENDING_UPLOADS unclaimed keys. */
export type IssueAvatarUploadResult =
  | { readonly kind: 'issued' }
  | { readonly kind: 'too-many-pending' }
  | { readonly kind: 'not-found' }

/** A stored profile as GET /v1/profile/:aci serves it, with the account's public identity key. */
export interface StoredProfile {
  readonly nameCiphertext: Buffer
  readonly aboutCiphertext: Buffer
  readonly avatarKey: string | null
  /** The sealed profile flags blob, opaque; null until a client first sends one. */
  readonly flagsCiphertext: Buffer | null
  /** The account's public identity key (identity_keys, MSGR-1.4). Public material. */
  readonly identityKey: Buffer
  /**
   * An opaque random token, fresh on every write (MSGR-11.48-SERVER): the
   * MSGR-2.13 change signal a client compares for equality on its next fetch,
   * so an avatar-only update is visible even though the avatar URL is
   * re-signed on every GET anyway. Deliberately not the write time, which
   * any authenticated caller could otherwise read; updated_at is not loaded.
   */
  readonly version: string
}

/** A fresh profile version: 128 random bits, base64url (22 characters). */
function newProfileVersion(): string {
  return randomBytes(16).toString('base64url')
}

/**
 * Encrypted profiles (MSGR-2.2-SERVER) in Postgres: one row per account
 * holding ciphertexts and the avatar object key. Nothing here can decrypt:
 * the profile key never reaches the server.
 */
export class ProfileStore {
  constructor(private readonly pool: Pool) {}

  /**
   * Create or replace the account's profile and return the avatar key it
   * replaced, so the caller can delete that object once this commits. The
   * replaced key also gets a deferred re-delete (recordAvatarDeletions) in
   * this transaction, since its upload URL may still be live.
   *
   * The accounts row is locked first (FOR NO KEY UPDATE, which conflicts with
   * itself and with deleteAccount's FOR UPDATE), so two writes for one account
   * serialize: each reads the key the other wrote, and no replaced key is ever
   * lost (which would orphan its object). It also makes a write racing account
   * deletion either land before it (and be erased with it) or see 'not-found'.
   *
   * A NEW avatar key must be one upload-url issued to this account and is
   * claimed here (its avatar_uploads row deleted, in this transaction):
   * otherwise 'avatar-not-issued' and nothing is written. Re-sending the
   * profile's current key needs no claim.
   *
   * Every write stores a fresh random version (MSGR-11.48-SERVER), the change
   * signal GET serves, so two writes in one millisecond or with a wall clock
   * stepped back still differ, and the signal reveals nothing about when the
   * write happened. updated_at is internal bookkeeping, never served; it still
   * moves strictly forward by at least 1 ms per write (MSGR-2.13-SERVER).
   */
  async upsertProfile(aci: string, write: ProfileWrite): Promise<UpsertProfileResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows: account } = await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR NO KEY UPDATE', [aci])
      if (account.length === 0) return { kind: 'not-found' }
      const { rows: previous } = await tx.query<{ avatar_key: string | null }>(
        'SELECT avatar_key FROM profiles WHERE aci = $1',
        [aci],
      )
      const previousAvatarKey = previous[0]?.avatar_key ?? null
      if (write.avatarKey !== null && write.avatarKey !== previousAvatarKey) {
        // Never-issued, another account's, already claimed, or past the claim
        // window (and so swept, or about to be): a key nothing tracks would
        // be an object only this profile row could ever delete.
        const { rows: claimed } = await tx.query(
          `DELETE FROM avatar_uploads
           WHERE avatar_key = $1 AND aci = $2 AND issued_at >= now() - make_interval(secs => $3)
           RETURNING 1`,
          [write.avatarKey, aci, AVATAR_UPLOAD_CLAIM_SECONDS],
        )
        if (claimed.length === 0) return { kind: 'avatar-not-issued' }
      }
      await tx.query(
        `INSERT INTO profiles (aci, name_ciphertext, about_ciphertext, avatar_key, version, flags_ciphertext)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (aci) DO UPDATE SET
           name_ciphertext = EXCLUDED.name_ciphertext,
           about_ciphertext = EXCLUDED.about_ciphertext,
           avatar_key = EXCLUDED.avatar_key,
           flags_ciphertext = COALESCE(EXCLUDED.flags_ciphertext, profiles.flags_ciphertext),
           version = EXCLUDED.version,
           updated_at = GREATEST(now(), profiles.updated_at + interval '1 millisecond')`,
        [aci, write.nameCiphertext, write.aboutCiphertext, write.avatarKey, newProfileVersion(), write.flagsCiphertext],
      )
      if (previousAvatarKey !== null && previousAvatarKey !== write.avatarKey) {
        await recordAvatarDeletions(tx, [previousAvatarKey])
      }
      return { kind: 'saved', previousAvatarKey }
    })
  }

  /**
   * Record `avatarKey` as issued to `aci`, before upload-url hands out its
   * presigned PUT. Locks the accounts row like upsertProfile, so it
   * serializes with account deletion: an issue either lands first (and its
   * row is read and erased with the account) or sees 'not-found'.
   */
  async issueAvatarUpload(aci: string, avatarKey: string): Promise<IssueAvatarUploadResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows: account } = await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR NO KEY UPDATE', [aci])
      if (account.length === 0) return { kind: 'not-found' }
      const { rows: pending } = await tx.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM avatar_uploads WHERE aci = $1',
        [aci],
      )
      if ((pending[0]?.n ?? 0) >= AVATAR_MAX_PENDING_UPLOADS) return { kind: 'too-many-pending' }
      await tx.query('INSERT INTO avatar_uploads (avatar_key, aci) VALUES ($1, $2)', [avatarKey, aci])
      return { kind: 'issued' }
    })
  }

  /**
   * Remove up to AVATAR_SWEEP_BATCH issued keys (any account) that went
   * unclaimed past AVATAR_UPLOAD_CLAIM_SECONDS and return them, so the caller
   * deletes their objects. One statement in its own transaction, taking no
   * lock but the rows it removes (SKIP LOCKED: a concurrent claim or sweep
   * keeps its row), so it cannot deadlock with account deletion or a claim.
   */
  async sweepExpiredAvatarUploads(): Promise<string[]> {
    const { rows } = await this.pool.query<{ avatar_key: string }>(
      `DELETE FROM avatar_uploads WHERE avatar_key IN (
         SELECT avatar_key FROM avatar_uploads
         WHERE issued_at < now() - make_interval(secs => $1)
         ORDER BY issued_at
         LIMIT $2
         FOR UPDATE SKIP LOCKED)
       RETURNING avatar_key`,
      [AVATAR_UPLOAD_CLAIM_SECONDS, AVATAR_SWEEP_BATCH],
    )
    return rows.map((row) => row.avatar_key)
  }

  /**
   * Remove up to AVATAR_SWEEP_BATCH deferred re-deletes (recordAvatarDeletions)
   * whose delete_after has passed and return their keys, so the caller deletes
   * those objects again: by now every upload URL for them is dead, so this
   * delete is final. Same locking shape as sweepExpiredAvatarUploads.
   */
  async sweepDueAvatarDeletions(): Promise<string[]> {
    const { rows } = await this.pool.query<{ avatar_key: string }>(
      `DELETE FROM avatar_deletions WHERE avatar_key IN (
         SELECT avatar_key FROM avatar_deletions
         WHERE delete_after < now()
         ORDER BY delete_after
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
       RETURNING avatar_key`,
      [AVATAR_SWEEP_BATCH],
    )
    return rows.map((row) => row.avatar_key)
  }

  /** The account's profile and identity key, or undefined when it has no profile. */
  async getProfile(aci: string): Promise<StoredProfile | undefined> {
    // Inner join: every registered account has an identity key, and a profile
    // whose identity key is missing has nothing a client could verify it against.
    const { rows } = await this.pool.query<{
      name_ciphertext: Buffer
      about_ciphertext: Buffer
      avatar_key: string | null
      flags_ciphertext: Buffer | null
      public_key: Buffer
      version: string
    }>(
      `SELECT p.name_ciphertext, p.about_ciphertext, p.avatar_key, p.flags_ciphertext, k.public_key, p.version
       FROM profiles p JOIN identity_keys k ON k.aci = p.aci
       WHERE p.aci = $1`,
      [aci],
    )
    const row = rows[0]
    if (row === undefined) return undefined
    return {
      nameCiphertext: row.name_ciphertext,
      aboutCiphertext: row.about_ciphertext,
      avatarKey: row.avatar_key,
      flagsCiphertext: row.flags_ciphertext,
      identityKey: row.public_key,
      version: row.version,
    }
  }
}
