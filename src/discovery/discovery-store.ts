import type { Pool } from 'pg'

/** One discoverable account whose number_hash a caller asked about. */
export interface DiscoveryMatch {
  readonly numberHash: Buffer
  readonly aci: string
}

/**
 * Read-only lookups for contact discovery (MSGR-2.3-SERVER). The store holds
 * no write path at all: nothing about a query — who asked, which hashes,
 * what matched — is ever persisted (docs/discovery.md).
 */
export class DiscoveryStore {
  constructor(private readonly pool: Pool) {}

  /**
   * The {numberHash, aci} of every account whose number_hash is in hashes and
   * that has not opted out (discoverable_by_number). One SELECT over the
   * UNIQUE number_hash index; an opted-out account is filtered in SQL, so it
   * can never reach the handler, let alone the response.
   */
  async lookupDiscoverable(hashes: readonly Buffer[]): Promise<DiscoveryMatch[]> {
    if (hashes.length === 0) return []
    const { rows } = await this.pool.query<{ aci: string, number_hash: Buffer }>(
      'SELECT aci, number_hash FROM accounts WHERE number_hash = ANY($1::bytea[]) AND discoverable_by_number',
      [hashes],
    )
    return rows.map((row) => ({ numberHash: row.number_hash, aci: row.aci }))
  }
}
