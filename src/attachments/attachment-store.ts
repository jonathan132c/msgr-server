import type { Pool } from 'pg'

/** Days an attachment lives after its upload URL was issued; older ones are 404 and swept (ticket MSGR-5.1-SERVER: "expire objects 45 days after upload"). */
export const ATTACHMENT_EXPIRY_DAYS = 45

/** Expired rows one sweep batch reads and deletes (ticket MSGR-5.1-SERVER). */
export const ATTACHMENT_SWEEP_BATCH = 500

/** The object-store key of an attachment: derived from its id, never stored (ticket MSGR-5.1-SERVER). */
export function attachmentObjectKey(id: string): string {
  return `attachments/${id}`
}

/** issue()'s outcome: 'not-found' when the uploader's account is gone. */
export type IssueAttachmentResult = { readonly kind: 'issued' } | { readonly kind: 'not-found' }

/**
 * The attachments table (MSGR-5.1-SERVER, migration 0013). It records only
 * (id, size, created_at, uploader_aci): the key that opens an attachment, its
 * filename and its content type travel only inside the client's E2E message
 * envelope. Every age comparison uses the database clock (now()), so tests move
 * time by updating created_at. Each method is a single statement, so none
 * needs a transaction.
 */
export class AttachmentStore {
  constructor(private readonly pool: Pool) {}

  /**
   * Record an attachment of `size` bytes uploaded by `aci`. The INSERT ... SELECT
   * from accounts makes a concurrently deleted account a 'not-found' instead of
   * a foreign-key error.
   */
  async issue(aci: string, id: string, size: number): Promise<IssueAttachmentResult> {
    const result = await this.pool.query(
      'INSERT INTO attachments (id, size, uploader_aci) SELECT $1, $2, aci FROM accounts WHERE aci = $3',
      [id, size, aci],
    )
    return (result.rowCount ?? 0) === 0 ? { kind: 'not-found' } : { kind: 'issued' }
  }

  /**
   * True when the attachment exists AND is younger than ATTACHMENT_EXPIRY_DAYS:
   * an expired one is gone to clients even while the sweep has not reached it.
   */
  async exists(id: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      'SELECT 1 FROM attachments WHERE id = $1 AND created_at > now() - make_interval(days => $2)',
      [id, ATTACHMENT_EXPIRY_DAYS],
    )
    return rows.length > 0
  }

  /** Up to `limit` ids at or past ATTACHMENT_EXPIRY_DAYS, oldest first. */
  async expiredIds(limit: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ id: string }>(
      `SELECT id FROM attachments WHERE created_at <= now() - make_interval(days => $1)
       ORDER BY created_at LIMIT $2`,
      [ATTACHMENT_EXPIRY_DAYS, limit],
    )
    return rows.map((row) => row.id)
  }

  /** Delete the rows for `ids`; returns how many went. */
  async remove(ids: readonly string[]): Promise<number> {
    if (ids.length === 0) return 0
    const result = await this.pool.query('DELETE FROM attachments WHERE id = ANY($1::uuid[])', [ids])
    return result.rowCount ?? 0
  }
}
