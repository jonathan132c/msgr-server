import type { FastifyBaseLogger } from 'fastify'
import type { Pool } from 'pg'

/** How often main.ts sweeps expired mailbox envelopes (ticket MSGR-1.6). */
export const MESSAGE_SWEEP_INTERVAL_MS = 10 * 60 * 1000

/** Delete every envelope whose expires_at has passed; returns how many went. */
export async function sweepExpiredMessagesOnce(pool: Pool): Promise<number> {
  const result = await pool.query('DELETE FROM messages WHERE expires_at <= now()')
  return result.rowCount ?? 0
}

/** A running sweep; stop() clears its timer. */
export interface MessageSweep {
  stop(): void
}

/**
 * Run sweepExpiredMessagesOnce every intervalMs. The timer is unref()'d so it
 * never keeps the process (or a test worker) alive, and a failed sweep is
 * logged rather than thrown — the next tick retries the same rows.
 */
export function startMessageSweep(pool: Pool, intervalMs: number, logger: FastifyBaseLogger): MessageSweep {
  const timer = setInterval(() => {
    sweepExpiredMessagesOnce(pool).then(
      (deleted) => {
        if (deleted > 0) logger.info({ deleted }, 'swept expired mailbox envelopes')
      },
      (err: unknown) => logger.error({ err }, 'mailbox envelope sweep failed'),
    )
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
