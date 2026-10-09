import type { FastifyBaseLogger } from 'fastify'
import type { Pool } from 'pg'
import type { ObjectStore } from '../profiles/object-store.js'
import { ATTACHMENT_SWEEP_BATCH, AttachmentStore, attachmentObjectKey } from './attachment-store.js'

/** How often main.ts sweeps expired attachments (ticket MSGR-5.1-SERVER). */
export const ATTACHMENT_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * Delete every attachment past ATTACHMENT_EXPIRY_DAYS: its object first, then
 * its row. Object deletes cannot join a Postgres transaction, so the order is
 * what keeps the two consistent: a failed object delete keeps the row (logged
 * with the attachment id) and the next sweep retries it, so a failure never
 * leaves an object that no row tracks. Returns how many rows went.
 */
export async function sweepExpiredAttachmentsOnce(
  pool: Pool,
  objects: Pick<ObjectStore, 'deleteObject'>,
  logger: FastifyBaseLogger,
): Promise<number> {
  const store = new AttachmentStore(pool)
  let deleted = 0
  for (;;) {
    const ids = await store.expiredIds(ATTACHMENT_SWEEP_BATCH)
    // Nothing expired is the common case (and the only case without an object
    // store, where upload-url answers 503 before any row exists): no delete is
    // tried, so an unconfigured store never logs a failure every hour.
    if (ids.length === 0) break
    const gone: string[] = []
    for (const id of ids) {
      try {
        await objects.deleteObject(attachmentObjectKey(id))
        gone.push(id)
      } catch (err) {
        logger.warn({ attachmentId: id, err: err instanceof Error ? err.message : String(err) }, 'attachment object delete failed')
      }
    }
    deleted += await store.remove(gone)
    // A short batch was the last one; a batch with no successful delete would
    // read the same failing rows again, so leave them for the next tick.
    if (ids.length < ATTACHMENT_SWEEP_BATCH || gone.length === 0) break
  }
  return deleted
}

/** A running sweep; stop() clears its timer. */
export interface AttachmentSweep {
  stop(): void
}

/**
 * Run sweepExpiredAttachmentsOnce every intervalMs. The timer is unref()'d so
 * it never keeps the process (or a test worker) alive, and a failed sweep is
 * logged rather than thrown: the next tick retries the same rows.
 */
export function startAttachmentSweep(
  pool: Pool,
  objects: Pick<ObjectStore, 'deleteObject'>,
  intervalMs: number,
  logger: FastifyBaseLogger,
): AttachmentSweep {
  const timer = setInterval(() => {
    sweepExpiredAttachmentsOnce(pool, objects, logger).then(
      (deleted) => {
        if (deleted > 0) logger.info({ deleted }, 'swept expired attachments')
      },
      (err: unknown) => logger.error({ err }, 'attachment sweep failed'),
    )
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
