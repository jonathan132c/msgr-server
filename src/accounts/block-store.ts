import type { Pool } from 'pg'

/** Most blocks one account may hold; bounds GET /v1/accounts/blocks (ticket MSGR-2.5, no spec figure: well above any real list). */
export const MAX_BLOCKS = 1024

export type BlockResult =
  /** The pair is stored (newly, or it already was: blocking twice is not an error). */
  | { readonly kind: 'blocked' }
  /** The blocker already holds MAX_BLOCKS other blocks; nothing was stored. */
  | { readonly kind: 'limit-reached' }

/**
 * The block list (MSGR-2.5) in Postgres: (blocker, blocked) pairs. The blocked
 * aci is any well-formed aci, not necessarily a live account, so neither
 * blocking nor the list says whether an account exists. Message requests stay
 * client-side; the relay keeps nothing about them beyond this list.
 */
export class BlockStore {
  constructor(private readonly pool: Pool) {}

  /**
   * PUT /v1/accounts/blocks/{aci}: store the pair unless the blocker is at
   * MAX_BLOCKS. An existing pair is success, never limit-reached, so a
   * client re-syncing its list cannot be refused for a block it already has.
   *
   * The cap is a READ COMMITTED count, so concurrent PUTs from one account can
   * overshoot it by a few rows; GET still returns at most MAX_BLOCKS. The
   * caller must not be the blocked aci (the route refuses it; the
   * blocks_not_self CHECK backs it).
   */
  async block(blockerAci: string, blockedAci: string): Promise<BlockResult> {
    const { rows } = await this.pool.query<{ existed: boolean, inserted: boolean }>(
      `WITH existing AS (
         SELECT 1 FROM blocks WHERE blocker_aci = $1 AND blocked_aci = $2
       ), ins AS (
         INSERT INTO blocks (blocker_aci, blocked_aci)
         SELECT $1::uuid, $2::uuid
         WHERE NOT EXISTS (SELECT 1 FROM existing)
           AND (SELECT count(*) FROM blocks WHERE blocker_aci = $1) < $3
         ON CONFLICT (blocker_aci, blocked_aci) DO NOTHING
         RETURNING 1
       )
       SELECT EXISTS (SELECT 1 FROM existing) AS existed, EXISTS (SELECT 1 FROM ins) AS inserted`,
      [blockerAci, blockedAci, MAX_BLOCKS],
    )
    const row = rows[0]
    if (row?.existed === true || row?.inserted === true) return { kind: 'blocked' }
    // Neither: the cap refused it, or a concurrent PUT of the same pair won the
    // ON CONFLICT race (invisible to this statement's snapshot). Re-read so the
    // second case is success, not a spurious limit-reached.
    const { rows: now } = await this.pool.query(
      'SELECT 1 FROM blocks WHERE blocker_aci = $1 AND blocked_aci = $2',
      [blockerAci, blockedAci],
    )
    return now.length === 1 ? { kind: 'blocked' } : { kind: 'limit-reached' }
  }

  /** DELETE /v1/accounts/blocks/{aci}: remove the pair; removing an absent pair is not an error. */
  async unblock(blockerAci: string, blockedAci: string): Promise<void> {
    await this.pool.query('DELETE FROM blocks WHERE blocker_aci = $1 AND blocked_aci = $2', [blockerAci, blockedAci])
  }

  /** GET /v1/accounts/blocks: the caller's blocked acis, oldest block first, at most MAX_BLOCKS. */
  async list(blockerAci: string): Promise<readonly string[]> {
    const { rows } = await this.pool.query<{ blocked_aci: string }>(
      'SELECT blocked_aci FROM blocks WHERE blocker_aci = $1 ORDER BY created_at, blocked_aci LIMIT $2',
      [blockerAci, MAX_BLOCKS],
    )
    return rows.map((row) => row.blocked_aci)
  }
}
