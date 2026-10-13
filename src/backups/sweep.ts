import type { FastifyBaseLogger } from 'fastify'
import type { Pool } from 'pg'
import type { ObjectStore } from '../profiles/object-store.js'
import { BACKUP_SWEEP_BATCH, BackupStore } from './backup-store.js'

/** How often main.ts sweeps expired backups and due object re-deletes (ticket MSGR-9.1-SERVER). */
export const BACKUP_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/** What one sweep removed. */
export interface BackupSweepResult {
  /** Backups past BACKUP_EXPIRY_DAYS whose rows went. */
  readonly expired: number
  /** Queued object keys whose object was deleted and whose row went. */
  readonly objects: number
}

/**
 * One sweep, in two steps. (1) Every backup unused for BACKUP_EXPIRY_DAYS is
 * deleted through the same transaction DELETE /v1/backups uses, with its
 * object keys queued in backup_deletions as due now (no upload URL issued 180
 * days ago is still alive). (2) Every due backup_deletions row is worked off:
 * the object first, then the row, so a failed delete keeps the row (logged
 * with its key) and the next sweep retries it; a failure never leaves an
 * object that no row tracks. Step 2 also re-deletes the objects of backups
 * deleted through the route once their upload URLs are dead, which removes an
 * object a late PUT re-created.
 */
export async function sweepBackupsOnce(
  pool: Pool,
  objects: Pick<ObjectStore, 'deleteObject'>,
  logger: FastifyBaseLogger,
): Promise<BackupSweepResult> {
  const store = new BackupStore(pool)
  let expired = 0
  for (;;) {
    const ids = await store.expiredBackupIds(BACKUP_SWEEP_BATCH)
    for (const id of ids) {
      // onlyExpired re-checks under the row lock: a backup used since it was listed stays.
      if ((await store.deleteBackup(id, { redeleteAfterSeconds: 0, onlyExpired: true })) !== undefined) expired += 1
    }
    if (ids.length < BACKUP_SWEEP_BATCH) break
  }

  let removed = 0
  for (;;) {
    const keys = await store.dueDeletions(BACKUP_SWEEP_BATCH)
    // Nothing due is the common case, and the only case without an object
    // store (no URL, so no key, is ever issued there): no delete is tried.
    if (keys.length === 0) break
    const gone: string[] = []
    for (const key of keys) {
      try {
        await objects.deleteObject(key)
        gone.push(key)
      } catch (err) {
        logger.warn({ objectKey: key, err: err instanceof Error ? err.message : String(err) }, 'backup object delete failed')
      }
    }
    removed += await store.removeDeletions(gone)
    // A short batch was the last; a batch with no successful delete would read
    // the same failing rows again, so leave them for the next tick.
    if (keys.length < BACKUP_SWEEP_BATCH || gone.length === 0) break
  }
  return { expired, objects: removed }
}

/** A running sweep; stop() clears its timer. */
export interface BackupSweep {
  stop(): void
}

/**
 * Run sweepBackupsOnce every intervalMs. Like the attachment sweep: the timer
 * is unref()'d, a failed sweep is logged rather than thrown, and a tick that
 * arrives while the previous sweep is still running is skipped (one warn
 * line) so two sweeps never send the same deletes.
 */
export function startBackupSweep(
  pool: Pool,
  objects: Pick<ObjectStore, 'deleteObject'>,
  intervalMs: number,
  logger: FastifyBaseLogger,
): BackupSweep {
  let running = false
  const timer = setInterval(() => {
    if (running) {
      logger.warn({ intervalMs }, 'backup sweep still running; skipping tick')
      return
    }
    running = true
    sweepBackupsOnce(pool, objects, logger)
      .then(
        (result) => {
          if (result.expired > 0 || result.objects > 0) logger.info(result, 'swept backups')
        },
        (err: unknown) => logger.error({ err }, 'backup sweep failed'),
      )
      .finally(() => {
        running = false
      })
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
