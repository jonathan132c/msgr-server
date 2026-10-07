import type { FastifyBaseLogger } from 'fastify'
import type { Pool } from 'pg'

/** How often main.ts sweeps expired registration sessions. */
export const SESSION_SWEEP_INTERVAL_MS = 5 * 60 * 1000

/**
 * Delete registration sessions that expired more than an hour ago; returns
 * how many went. WHY not every expired row: sessions expire after 15 minutes
 * but count against the per-number and per-IP limits for a rolling hour, so
 * deleting at expiry would quietly refill those budgets. expires_at is
 * created_at + 15 min, so this keeps every row the hourly counts still read.
 */
export async function sweepOnce(pool: Pool): Promise<number> {
  const result = await pool.query(
    `DELETE FROM registration_sessions WHERE expires_at < now() - interval '1 hour'`,
  )
  return result.rowCount ?? 0
}

/** A running sweep; stop() clears its timer. */
export interface SessionSweep {
  stop(): void
}

/**
 * Run sweepOnce every intervalMs. The timer is unref()'d so it never keeps
 * the process (or a test worker) alive, and a failed sweep is logged rather
 * than thrown — the next tick retries, and lazy expiry already hides the rows.
 */
export function startSessionSweep(pool: Pool, intervalMs: number, logger: FastifyBaseLogger): SessionSweep {
  const timer = setInterval(() => {
    sweepOnce(pool).then(
      (deleted) => {
        if (deleted > 0) logger.info({ deleted }, 'swept expired registration sessions')
      },
      (err: unknown) => logger.error({ err }, 'registration session sweep failed'),
    )
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
