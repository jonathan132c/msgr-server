import type { Pool } from 'pg'
import { withTransaction } from '../db/pool.js'

/** One PUT /v1/profile write, already decoded and validated. Ciphertexts are opaque bytes the server cannot open. */
export interface ProfileWrite {
  readonly nameCiphertext: Buffer
  readonly aboutCiphertext: Buffer
  /** The avatar object's key, or null for no avatar. */
  readonly avatarKey: string | null
}

/** upsertProfile's outcome: the avatar key the write replaced (null when there was none), or 'not-found' when the account is gone. */
export type UpsertProfileResult =
  | { readonly kind: 'saved', readonly previousAvatarKey: string | null }
  | { readonly kind: 'not-found' }

/** A stored profile as GET /v1/profile/:aci serves it, with the account's public identity key. */
export interface StoredProfile {
  readonly nameCiphertext: Buffer
  readonly aboutCiphertext: Buffer
  readonly avatarKey: string | null
  /** The account's public identity key (identity_keys, MSGR-1.4). Public material. */
  readonly identityKey: Buffer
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
   * replaced, so the caller can delete that object once this commits.
   *
   * The accounts row is locked first (FOR NO KEY UPDATE, which conflicts with
   * itself and with deleteAccount's FOR UPDATE), so two writes for one account
   * serialize: each reads the key the other wrote, and no replaced key is ever
   * lost (which would orphan its object). It also makes a write racing account
   * deletion either land before it (and be erased with it) or see 'not-found'.
   */
  async upsertProfile(aci: string, write: ProfileWrite): Promise<UpsertProfileResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows: account } = await tx.query('SELECT 1 FROM accounts WHERE aci = $1 FOR NO KEY UPDATE', [aci])
      if (account.length === 0) return { kind: 'not-found' }
      const { rows: previous } = await tx.query<{ avatar_key: string | null }>(
        'SELECT avatar_key FROM profiles WHERE aci = $1',
        [aci],
      )
      await tx.query(
        `INSERT INTO profiles (aci, name_ciphertext, about_ciphertext, avatar_key)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (aci) DO UPDATE SET
           name_ciphertext = EXCLUDED.name_ciphertext,
           about_ciphertext = EXCLUDED.about_ciphertext,
           avatar_key = EXCLUDED.avatar_key,
           updated_at = now()`,
        [aci, write.nameCiphertext, write.aboutCiphertext, write.avatarKey],
      )
      return { kind: 'saved', previousAvatarKey: previous[0]?.avatar_key ?? null }
    })
  }

  /** The account's profile and identity key, or undefined when it has no profile. */
  async getProfile(aci: string): Promise<StoredProfile | undefined> {
    // Inner join: every registered account has an identity key, and a profile
    // whose identity key is missing has nothing a client could verify it against.
    const { rows } = await this.pool.query<{
      name_ciphertext: Buffer
      about_ciphertext: Buffer
      avatar_key: string | null
      public_key: Buffer
    }>(
      `SELECT p.name_ciphertext, p.about_ciphertext, p.avatar_key, k.public_key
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
      identityKey: row.public_key,
    }
  }
}
