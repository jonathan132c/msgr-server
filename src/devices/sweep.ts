import type { FastifyBaseLogger } from 'fastify'
import type { Pool } from 'pg'
import { PRIMARY_DEVICE_ID } from '../accounts/account-store.js'

/** A linked device unseen for longer than this many days is unlinked by the sweep (ticket MSGR-7.1-SERVER). */
export const IDLE_DEVICE_DAYS = 45

/** How often main.ts sweeps idle linked devices and expired unspent link codes (ticket MSGR-7.1-SERVER). */
export const IDLE_DEVICE_SWEEP_INTERVAL_MS = 60 * 60 * 1000

/**
 * Unlink every non-primary device whose last_seen_at is older than
 * IDLE_DEVICE_DAYS (database clock). Its prekeys and push token cascade with
 * the devices row; its pending mail is deleted in the same statement, since
 * messages has no foreign key. Device 1 is excluded unconditionally: an idle
 * primary is the account, not a stale link. Returns how many devices went.
 */
export async function sweepIdleDevicesOnce(pool: Pool): Promise<number> {
  const { rows } = await pool.query<{ unlinked: number }>(
    `WITH gone AS (
       DELETE FROM devices
       WHERE device_id <> $1 AND last_seen_at < now() - make_interval(days => $2)
       RETURNING aci, device_id
     ), mail AS (
       DELETE FROM messages m USING gone g
       WHERE m.destination_aci = g.aci AND m.destination_device_id = g.device_id
       RETURNING 1
     )
     SELECT (SELECT count(*) FROM gone)::int AS unlinked`,
    [PRIMARY_DEVICE_ID, IDLE_DEVICE_DAYS],
  )
  return rows[0]?.unlinked ?? 0
}

/**
 * Delete UNSPENT link codes past their expiry. A spent code is kept, so a
 * replay answers 410 however late it comes (ticket MSGR-7.1 AC3); it goes with
 * the device that minted it (the foreign key cascades on re-registration and
 * account deletion), so the table holds at most one row per completed link.
 */
export async function sweepExpiredLinkCodesOnce(pool: Pool): Promise<number> {
  const result = await pool.query('DELETE FROM link_codes WHERE used_at IS NULL AND expires_at <= now()')
  return result.rowCount ?? 0
}

/** A running sweep; stop() clears its timer. */
export interface IdleDeviceSweep {
  stop(): void
}

/**
 * Run sweepIdleDevicesOnce and sweepExpiredLinkCodesOnce every intervalMs.
 * The timer is unref()'d so it never keeps the process (or a test worker)
 * alive, and a failed sweep is logged rather than thrown — the next tick
 * retries the same rows.
 */
export function startIdleDeviceSweep(pool: Pool, intervalMs: number, logger: FastifyBaseLogger): IdleDeviceSweep {
  const timer = setInterval(() => {
    sweepIdleDevicesOnce(pool).then(
      (unlinked) => {
        if (unlinked > 0) logger.info({ unlinked }, 'unlinked idle devices')
      },
      (err: unknown) => logger.error({ err }, 'idle device sweep failed'),
    )
    sweepExpiredLinkCodesOnce(pool).catch((err: unknown) => logger.error({ err }, 'link code sweep failed'))
  }, intervalMs)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
