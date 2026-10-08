import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { hashCode, mintCode, verifyCode } from '../crypto/code-hash.js'
import { openDestination, sealDestination } from '../crypto/destination-seal.js'
import { numberHash } from '../crypto/number-hash.js'
import { withTransaction } from '../db/pool.js'

/** Session lifetime from creation (ticket MSGR-1.3). */
export const SESSION_TTL_SECONDS = 15 * 60
/** Minimum gap between two codes for one session. */
export const CODE_BACKOFF_SECONDS = 60
/** Most codes one session may mint. */
export const MAX_CODES_PER_SESSION = 5
/** Wrong verify attempts that burn a session for good. */
export const MAX_VERIFY_ATTEMPTS = 5
/** Most sessions one number_hash may open per rolling hour. */
export const MAX_SESSIONS_PER_NUMBER_PER_HOUR = 3
/** Most sessions one client IP may open per rolling hour. */
export const MAX_SESSIONS_PER_IP_PER_HOUR = 10

// pg_advisory_xact_lock(class, key) namespaces. Locks are always taken number
// first, then IP, so two creations can never wait on each other in a cycle.
const LOCK_CLASS_NUMBER = 7_340_101
const LOCK_CLASS_IP = 7_340_102

/** Refused by a rate limit; retryAfter is whole seconds until the request can succeed. */
export interface RateLimited {
  readonly kind: 'rate-limited'
  readonly retryAfter: number
}

export type CreateResult =
  | { readonly kind: 'created', readonly sessionId: string, readonly nextCodeAt: Date }
  | RateLimited

export type RequestCodeResult =
  | { readonly kind: 'minted', readonly code: string, readonly e164: string, readonly nextCodeAt: Date }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'burned' }
  | { readonly kind: 'already-verified' }
  | RateLimited

export type VerifyResult =
  | { readonly kind: 'verified' }
  | { readonly kind: 'incorrect', readonly attemptsRemaining: number }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'burned' }
  | { readonly kind: 'already-verified' }
  | { readonly kind: 'no-code' }

/**
 * A session row locked for POST /registration (MSGR-1.4). Only 'claimable'
 * may proceed; it carries the number_hash the account is keyed by (the raw
 * number is long gone — the sealed destination is cleared on verify).
 */
export type ClaimResult =
  | { readonly kind: 'claimable', readonly numberHash: Buffer }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'burned' }
  | { readonly kind: 'not-verified' }
  | { readonly kind: 'already-consumed' }

export type ConsumeResult =
  | { readonly kind: 'consumed', readonly numberHash: Buffer }
  | Exclude<ClaimResult, { readonly kind: 'claimable' }>

/** The config the store needs: Argon2id cost for code hashes, the pepper for number_hash and the (separate) seal secret. */
export interface SessionStoreOptions {
  readonly argon2MemoryKib: number
  readonly numberHashPepper: string
  /** config.destinationSealSecret: keys the sealed destination; never the (servable) pepper. */
  readonly destinationSealSecret: string
}

interface LockedRow {
  attempts: number
  codes_sent: number
  code_hash: string | null
  destination_sealed: Buffer | null
  verified_at: Date | null
  expired: boolean
  code_wait: number | null
  ttl: number
}

// Whole seconds, never 0: a client told "retry after 0" would retry into the same refusal.
function seconds(value: number | null | undefined): number {
  return Math.max(1, value ?? 1)
}

/**
 * Registration sessions in Postgres. Every mutation runs in one transaction
 * and takes the session row FOR UPDATE (or, for creation, advisory locks on
 * the number_hash and IP), so concurrent requests cannot both pass a limit
 * check or both spend the same verify attempt. All time comparisons use the
 * database clock (now()), never the app's, so tests move time by updating rows.
 * Expired sessions are treated as absent (lazy expiry); the sweep deletes them.
 */
export class RegistrationSessionStore {
  constructor(
    private readonly pool: Pool,
    private readonly options: SessionStoreOptions,
  ) {}

  /**
   * Open a session for an already-normalised E.164 number, unless the number
   * or the client IP has used up its hourly budget. Rows count against the
   * budget for the whole rolling hour, even after they expire.
   */
  async create(e164: string, clientIp: string): Promise<CreateResult> {
    const hash = numberHash(e164, this.options.numberHashPepper)
    return withTransaction(this.pool, async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_NUMBER, hash.toString('hex')])
      await tx.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [LOCK_CLASS_IP, clientIp])

      const byNumber = await this.windowCount(tx, 'number_hash = $1', hash)
      if (byNumber.n >= MAX_SESSIONS_PER_NUMBER_PER_HOUR) return { kind: 'rate-limited', retryAfter: seconds(byNumber.retry) }
      const byIp = await this.windowCount(tx, 'client_ip = $1::inet', clientIp)
      if (byIp.n >= MAX_SESSIONS_PER_IP_PER_HOUR) return { kind: 'rate-limited', retryAfter: seconds(byIp.retry) }

      const sessionId = randomUUID()
      const sealed = sealDestination(e164, sessionId, this.options.destinationSealSecret)
      const { rows } = await tx.query<{ created_at: Date }>(
        `INSERT INTO registration_sessions (id, number_hash, destination_sealed, expires_at, client_ip)
         VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5::inet)
         RETURNING created_at`,
        [sessionId, hash, sealed, SESSION_TTL_SECONDS, clientIp],
      )
      // A new session may request its first code immediately.
      return { kind: 'created', sessionId, nextCodeAt: rows[0]?.created_at ?? new Date() }
    })
  }

  /**
   * Mint a fresh code for a session, store only its Argon2id hash, and return
   * the raw code plus the destination for the caller to hand to the sender.
   *
   * Ordering: the hash, codes_sent and next_code_at commit BEFORE the code is
   * sent. If sending then fails, the session has spent a resend slot without
   * delivering a code — the safe direction. The opposite order could deliver a
   * code the database then rolls back (a live code nobody can verify), or let
   * a failing sender be retried past the backoff and the 5-code cap.
   */
  async requestCode(sessionId: string): Promise<RequestCodeResult> {
    return withTransaction(this.pool, async (tx) => {
      const row = await this.lockRow(tx, sessionId)
      if (row === undefined || row.expired) return { kind: 'not-found' }
      if (row.attempts >= MAX_VERIFY_ATTEMPTS) return { kind: 'burned' }
      if (row.verified_at !== null) return { kind: 'already-verified' }
      if (row.code_wait !== null && row.code_wait > 0) return { kind: 'rate-limited', retryAfter: seconds(row.code_wait) }
      // Out of codes: nothing will change before the session expires, so wait that long (then start over).
      if (row.codes_sent >= MAX_CODES_PER_SESSION) return { kind: 'rate-limited', retryAfter: seconds(row.ttl) }
      if (row.destination_sealed === null) return { kind: 'not-found' }

      const e164 = openDestination(row.destination_sealed, sessionId, this.options.destinationSealSecret)
      const code = mintCode()
      const codeHash = await hashCode(code, this.options.argon2MemoryKib)
      const { rows } = await tx.query<{ next_code_at: Date }>(
        `UPDATE registration_sessions
         SET code_hash = $2, codes_sent = codes_sent + 1, next_code_at = now() + make_interval(secs => $3)
         WHERE id = $1
         RETURNING next_code_at`,
        [sessionId, codeHash, CODE_BACKOFF_SECONDS],
      )
      return { kind: 'minted', code, e164, nextCodeAt: rows[0]?.next_code_at ?? new Date() }
    })
  }

  /**
   * Check a code against the session's Argon2id hash (constant-time in the
   * library). A wrong code spends an attempt in the same transaction; the
   * MAX_VERIFY_ATTEMPTS-th wrong code burns the session, clearing the hash so
   * no code — not even the right one — is ever accepted again. Success sets
   * verified_at and clears the hash and the sealed destination.
   */
  async verify(sessionId: string, code: string): Promise<VerifyResult> {
    return withTransaction(this.pool, async (tx) => {
      const row = await this.lockRow(tx, sessionId)
      if (row === undefined || row.expired) return { kind: 'not-found' }
      if (row.attempts >= MAX_VERIFY_ATTEMPTS) return { kind: 'burned' }
      if (row.verified_at !== null) return { kind: 'already-verified' }
      if (row.code_hash === null) return { kind: 'no-code' }

      if (await verifyCode(code, row.code_hash)) {
        await tx.query(
          `UPDATE registration_sessions
           SET verified_at = now(), code_hash = NULL, destination_sealed = NULL
           WHERE id = $1`,
          [sessionId],
        )
        return { kind: 'verified' }
      }

      const attempts = row.attempts + 1
      const burned = attempts >= MAX_VERIFY_ATTEMPTS
      await tx.query(
        `UPDATE registration_sessions
         SET attempts = $2,
             code_hash = CASE WHEN $3 THEN NULL ELSE code_hash END,
             destination_sealed = CASE WHEN $3 THEN NULL ELSE destination_sealed END
         WHERE id = $1`,
        [sessionId, attempts, burned],
      )
      return { kind: 'incorrect', attemptsRemaining: MAX_VERIFY_ATTEMPTS - attempts }
    })
  }

  /**
   * Spend a verified session: the single-use step of POST /registration.
   * The account work itself goes through claimVerifiedSession and
   * markSessionConsumed inside AccountStore's own transaction, so a refused
   * registration (423) leaves the session usable for the retry with a PIN.
   */
  async consume(sessionId: string): Promise<ConsumeResult> {
    return withTransaction(this.pool, async (tx) => {
      const claim = await claimVerifiedSession(tx, sessionId)
      if (claim.kind !== 'claimable') return claim
      await markSessionConsumed(tx, sessionId)
      return { kind: 'consumed', numberHash: claim.numberHash }
    })
  }

  private async windowCount(tx: PoolClient, where: string, value: unknown): Promise<{ n: number, retry: number | null }> {
    const { rows } = await tx.query<{ n: number, retry: number | null }>(
      `SELECT count(*)::int AS n,
              ceil(extract(epoch FROM min(created_at) + interval '1 hour' - now()))::int AS retry
       FROM registration_sessions
       WHERE ${where} AND created_at > now() - interval '1 hour'`,
      [value],
    )
    return rows[0] ?? { n: 0, retry: null }
  }

  private async lockRow(tx: PoolClient, sessionId: string): Promise<LockedRow | undefined> {
    const { rows } = await tx.query<LockedRow>(
      `SELECT attempts, codes_sent, code_hash, destination_sealed, verified_at,
              expires_at <= now() AS expired,
              ceil(extract(epoch FROM next_code_at - now()))::int AS code_wait,
              ceil(extract(epoch FROM expires_at - now()))::int AS ttl
       FROM registration_sessions
       WHERE id = $1
       FOR UPDATE`,
      [sessionId],
    )
    return rows[0]
  }
}

interface ClaimRow {
  number_hash: Buffer
  attempts: number
  verified_at: Date | null
  consumed_at: Date | null
  expired: boolean
}

/**
 * Lock a session row FOR UPDATE inside the caller's transaction and say
 * whether it may be spent by POST /registration. Writes nothing. A consumed
 * session reads as 'already-consumed' (409) even past its expiry, until the
 * sweep deletes it, so a replay is told exactly why it failed.
 */
export async function claimVerifiedSession(tx: PoolClient, sessionId: string): Promise<ClaimResult> {
  const { rows } = await tx.query<ClaimRow>(
    `SELECT number_hash, attempts, verified_at, consumed_at, expires_at <= now() AS expired
     FROM registration_sessions
     WHERE id = $1
     FOR UPDATE`,
    [sessionId],
  )
  const row = rows[0]
  if (row === undefined) return { kind: 'not-found' }
  if (row.consumed_at !== null) return { kind: 'already-consumed' }
  if (row.expired) return { kind: 'not-found' }
  if (row.attempts >= MAX_VERIFY_ATTEMPTS) return { kind: 'burned' }
  if (row.verified_at === null) return { kind: 'not-verified' }
  return { kind: 'claimable', numberHash: row.number_hash }
}

/** Mark a claimed session spent (consumed_at = now()); call only after claimVerifiedSession in the same transaction. */
export async function markSessionConsumed(tx: PoolClient, sessionId: string): Promise<void> {
  await tx.query('UPDATE registration_sessions SET consumed_at = now() WHERE id = $1', [sessionId])
}

/**
 * Spend one attempt of a claimed session on a wrong registration-lock PIN.
 * PIN guesses share the session's MAX_VERIFY_ATTEMPTS budget with code
 * guesses, so one verified session cannot brute-force a PIN; returns whether
 * the session is now burned.
 */
export async function spendSessionAttempt(tx: PoolClient, sessionId: string): Promise<boolean> {
  const { rows } = await tx.query<{ attempts: number }>(
    'UPDATE registration_sessions SET attempts = attempts + 1 WHERE id = $1 RETURNING attempts',
    [sessionId],
  )
  return (rows[0]?.attempts ?? MAX_VERIFY_ATTEMPTS) >= MAX_VERIFY_ATTEMPTS
}
