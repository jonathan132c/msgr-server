import { randomBytes } from 'node:crypto'
import type { Pool } from 'pg'
import { withTransaction } from '../db/pool.js'

/** Random bytes in a username link id: 128 bits (ticket MSGR-2.4-SERVER); migration 0009 CHECKs the length. */
export const LINK_ID_BYTES = 16

/** Largest username ciphertext a link may carry, in bytes (migration 0009's CHECK); a username is at most 35 chars. */
export const MAX_USERNAME_CIPHERTEXT_BYTES = 128

export type SetLinkResult =
  | { readonly kind: 'created', readonly linkId: string }
  /** The account holds no confirmed username, so there is nothing for a link to point at. */
  | { readonly kind: 'no-username' }

export type ResolveLinkResult =
  | { readonly kind: 'found', readonly usernameCiphertext: Buffer }
  /** Never minted, replaced by a newer mint, or revoked: one answer, so resolve is no oracle for which. */
  | { readonly kind: 'not-found' }

/**
 * Username links (MSGR-2.4) in Postgres: one row per account mapping a random
 * 128-bit link id to the username ciphertext the client uploaded. The server
 * stores those bytes untouched and never sees the key that opens them (it
 * lives in the link's URL fragment, which never reaches the server).
 */
export class UsernameLinkStore {
  constructor(private readonly pool: Pool) {}

  /**
   * Mint a fresh link id for the account and store the ciphertext against it,
   * replacing any previous link in the same statement, so the old id stops
   * resolving the moment the new one exists. Returns the id as lowercase hex.
   * The account row is locked first, the same row UsernameStore's confirm and
   * deleteUsername update before they clear the link, so a mint can never
   * slip in after a username delete and leave a link to nothing.
   */
  async setLink(aci: string, usernameCiphertext: Buffer): Promise<SetLinkResult> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ username: string | null }>(
        'SELECT username FROM accounts WHERE aci = $1 FOR UPDATE',
        [aci],
      )
      if (rows[0]?.username == null) return { kind: 'no-username' }
      const linkId = randomBytes(LINK_ID_BYTES)
      await tx.query(
        `INSERT INTO username_links (aci, link_id, username_ciphertext) VALUES ($1, $2, $3)
         ON CONFLICT (aci) DO UPDATE SET link_id = EXCLUDED.link_id,
           username_ciphertext = EXCLUDED.username_ciphertext, created_at = now()`,
        [aci, linkId, usernameCiphertext],
      )
      return { kind: 'created', linkId: linkId.toString('hex') }
    })
  }

  /** Revoke the account's link. Idempotent: an account without one is left as it is. */
  async deleteLink(aci: string): Promise<void> {
    await this.pool.query('DELETE FROM username_links WHERE aci = $1', [aci])
  }

  /** The ciphertext stored against a raw 16-byte link id. */
  async resolve(linkId: Buffer): Promise<ResolveLinkResult> {
    const { rows } = await this.pool.query<{ username_ciphertext: Buffer }>(
      'SELECT username_ciphertext FROM username_links WHERE link_id = $1',
      [linkId],
    )
    const usernameCiphertext = rows[0]?.username_ciphertext
    return usernameCiphertext === undefined ? { kind: 'not-found' } : { kind: 'found', usernameCiphertext }
  }
}
