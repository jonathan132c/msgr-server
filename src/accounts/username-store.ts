import { createHash, randomBytes, randomInt } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { MAX_DISCRIMINATOR, MIN_DISCRIMINATOR, canonicalUsername, usernameHash } from '../crypto/username-hash.js'
import { withTransaction } from '../db/pool.js'

/** How long a reservation holds its nickname.NN before confirm answers 410 (ticket MSGR-2.1-SERVER). */
export const RESERVATION_MINUTES = 5

// pg_advisory_xact_lock class for one nickname, beside migrate's 7_340_001,
// session-store's 7_340_101/102 and account-store's 7_340_103. Reserve and
// confirm take it; nothing else does, so there is no ordering to get wrong.
const LOCK_CLASS_NICKNAME = 7_340_104

export type ReserveResult =
  | { readonly kind: 'reserved', readonly username: string, readonly reservationToken: string }
  /** Every discriminator 01-99 is held by a confirmed username or a live reservation. */
  | { readonly kind: 'exhausted' }

export type ConfirmResult =
  | { readonly kind: 'confirmed', readonly username: string }
  /** No live reservation of this account carries the token: unknown, expired, or another account's. */
  | { readonly kind: 'expired' }

export type LookupResult = { readonly kind: 'found', readonly aci: string } | { readonly kind: 'not-found' }

/** Options for UsernameStore; tests inject the discriminator picker. */
export interface UsernameStoreOptions {
  /** A uniform random integer in [0, n); crypto.randomInt when absent. */
  readonly randomIndex?: (n: number) => number
}

function tokenHash(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest()
}

/**
 * Usernames in Postgres: reservations, confirmation, deletion and lookup by
 * hash. Like the other stores, every time comparison runs on the database
 * clock (now()), so tests move time by updating rows. A discriminator is
 * "taken" when a confirmed accounts.username or a live reservation holds it;
 * both are derived from rows that exist right now, so deleting a username or
 * letting a reservation lapse frees its discriminator with no sweep.
 */
export class UsernameStore {
  private readonly randomIndex: (n: number) => number

  constructor(
    private readonly pool: Pool,
    options: UsernameStoreOptions = {},
  ) {
    this.randomIndex = options.randomIndex ?? ((n) => randomInt(n))
  }

  /**
   * Reserve a random free discriminator for an already case-folded, validated
   * nickname. Replaces the account's previous reservation (whatever its
   * nickname). Same-nickname reserves serialize on an advisory lock, so two
   * concurrent callers can never pick the same discriminator.
   */
  async reserve(aci: string, nickname: string): Promise<ReserveResult> {
    return withTransaction(this.pool, async (tx) => {
      await this.lockNickname(tx, nickname)
      await tx.query('DELETE FROM username_reservations WHERE aci = $1', [aci])
      await tx.query('DELETE FROM username_reservations WHERE nickname = $1 AND expires_at <= now()', [nickname])

      const candidates: string[] = []
      for (let d = MIN_DISCRIMINATOR; d <= MAX_DISCRIMINATOR; d += 1) candidates.push(canonicalUsername(nickname, d))
      const taken = new Set<number>()
      // Exact matches only: a nickname may contain '_', which LIKE would treat as a wildcard.
      const confirmed = await tx.query<{ username: string }>(
        'SELECT username FROM accounts WHERE username = ANY($1::text[])',
        [candidates],
      )
      for (const row of confirmed.rows) taken.add(Number(row.username.slice(nickname.length + 1)))
      const held = await tx.query<{ discriminator: number }>(
        'SELECT discriminator FROM username_reservations WHERE nickname = $1',
        [nickname],
      )
      for (const row of held.rows) taken.add(Number(row.discriminator))

      const free: number[] = []
      for (let d = MIN_DISCRIMINATOR; d <= MAX_DISCRIMINATOR; d += 1) if (!taken.has(d)) free.push(d)
      if (free.length === 0) return { kind: 'exhausted' }
      const discriminator = free[this.randomIndex(free.length)]
      if (discriminator === undefined) throw new Error('randomIndex returned an index outside the free set')

      const reservationToken = randomBytes(32).toString('base64url')
      await tx.query(
        `INSERT INTO username_reservations (aci, nickname, discriminator, token_hash, expires_at)
         VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
        [aci, nickname, discriminator, tokenHash(reservationToken), RESERVATION_MINUTES],
      )
      return { kind: 'reserved', username: canonicalUsername(nickname, discriminator), reservationToken }
    })
  }

  /**
   * Spend a live reservation: set the account's username and username_hash
   * (replacing any previous one, which frees its discriminator), delete the
   * reservation, and revoke the account's username link (MSGR-2.4): it holds
   * the OLD username's ciphertext, and a link must not outlive its subject.
   * An unknown token, an expired one and another account's all answer
   * 'expired' and change nothing, so the reply is no oracle.
   */
  async confirm(aci: string, reservationToken: string): Promise<ConfirmResult> {
    const hash = tokenHash(reservationToken)
    return withTransaction(this.pool, async (tx) => {
      const probe = await tx.query<{ nickname: string }>(
        'SELECT nickname FROM username_reservations WHERE aci = $1 AND token_hash = $2',
        [aci, hash],
      )
      const nickname = probe.rows[0]?.nickname
      if (nickname === undefined) return { kind: 'expired' }
      // The same lock as reserve, so a concurrent reserve of this nickname sees
      // either the live reservation or the confirmed username, never neither.
      await this.lockNickname(tx, nickname)
      const { rows } = await tx.query<{ nickname: string, discriminator: number }>(
        `DELETE FROM username_reservations
         WHERE aci = $1 AND token_hash = $2 AND expires_at > now()
         RETURNING nickname, discriminator`,
        [aci, hash],
      )
      const reservation = rows[0]
      if (reservation === undefined) return { kind: 'expired' }
      const username = canonicalUsername(reservation.nickname, Number(reservation.discriminator))
      await tx.query('UPDATE accounts SET username = $2, username_hash = $3 WHERE aci = $1', [
        aci,
        username,
        usernameHash(username),
      ])
      // After the accounts UPDATE: that row lock is the one setLink takes FOR
      // UPDATE, so no mint can land between this delete and the commit.
      await tx.query('DELETE FROM username_links WHERE aci = $1', [aci])
      return { kind: 'confirmed', username }
    })
  }

  /**
   * Remove the account's username, its hash, any pending reservation and its
   * username link (MSGR-2.4), so a shared link stops resolving with the name.
   * Idempotent: an account without a username is left as it is.
   */
  async deleteUsername(aci: string): Promise<void> {
    await withTransaction(this.pool, async (tx) => {
      await tx.query('DELETE FROM username_reservations WHERE aci = $1', [aci])
      await tx.query('UPDATE accounts SET username = NULL, username_hash = NULL WHERE aci = $1', [aci])
      await tx.query('DELETE FROM username_links WHERE aci = $1', [aci])
    })
  }

  /** The account holding the username whose SHA-256 is `hash`. */
  async lookupByHash(hash: Buffer): Promise<LookupResult> {
    const { rows } = await this.pool.query<{ aci: string }>('SELECT aci FROM accounts WHERE username_hash = $1', [hash])
    const aci = rows[0]?.aci
    return aci === undefined ? { kind: 'not-found' } : { kind: 'found', aci }
  }

  private async lockNickname(tx: PoolClient, nickname: string): Promise<void> {
    await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_NICKNAME, nickname])
  }
}
