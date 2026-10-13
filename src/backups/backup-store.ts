import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'

/** Days a backup lives without a verified request; older ones are 404 and swept (ticket MSGR-9.1-SERVER: "unused backups expire after 180 days"). */
export const BACKUP_EXPIRY_DAYS = 180

/** Expired backups (and due deletions) one sweep batch reads (ticket MSGR-9.1-SERVER, as ATTACHMENT_SWEEP_BATCH). */
export const BACKUP_SWEEP_BATCH = 500

/**
 * How long a backup archive or media upload URL is valid: 1 hour, as an
 * attachment's (ticket MSGR-9.1-SERVER). It also sets how long a deleted
 * backup's object keys wait in backup_deletions for their re-delete: past it,
 * no URL that could re-create an object is still alive.
 */
export const BACKUP_UPLOAD_URL_TTL_SECONDS = 3600

/** A backup's storage tier (ticket MSGR-9.1-SERVER): free = archive only (<= 100 MiB), paid = archive (<= 5 GiB) plus media. */
export type BackupTier = 'free' | 'paid'

/** The object-store key of a backup's archive: derived from its generation, never stored (ticket MSGR-9.1-SERVER). */
export function backupArchiveObjectKey(generation: string): string {
  return `backups/${generation}/archive`
}

/** The object-store key of one paid-tier media object: derived, never stored (ticket MSGR-9.1-SERVER). */
export function backupMediaObjectKey(generation: string, mediaId: string): string {
  return `backup-media/${generation}/${mediaId}`
}

/** One live backup as the routes see it. Nothing here could decrypt the archive. */
export interface BackupRecord {
  readonly backupId: Buffer
  /** The registered auth public key (0x05 || X25519): verifies request signatures, opens nothing. */
  readonly publicKey: Buffer
  /** The random per-registration id the object keys derive from. */
  readonly generation: string
  readonly tier: BackupTier
  /** The signed size of the latest archive upload URL; undefined before the first. */
  readonly archiveBytes: number | undefined
  readonly archiveUpdatedAt: Date | undefined
  readonly createdAt: Date
  readonly lastUsedAt: Date
}

/** info()'s summary: the record plus the paid-tier media totals. */
export interface BackupInfo extends BackupRecord {
  readonly mediaCount: number
  readonly mediaBytes: number
}

/** register()'s outcome: 'conflict' when a live backup already holds this id under a different key. */
export type RegisterBackupResult = 'registered' | 'conflict'

interface BackupRow {
  backup_id: Buffer
  auth_public_key: Buffer
  generation: string
  tier: BackupTier
  // bigint arrives as text from pg; Number() is exact below 2^53, and the CHECK caps it at 5 GiB.
  archive_bytes: string | null
  archive_updated_at: Date | null
  created_at: Date
  last_used_at: Date
}

const BACKUP_COLUMNS = 'backup_id, auth_public_key, generation, tier, archive_bytes, archive_updated_at, created_at, last_used_at'

function toRecord(row: BackupRow): BackupRecord {
  return {
    backupId: row.backup_id,
    publicKey: row.auth_public_key,
    generation: row.generation,
    tier: row.tier,
    archiveBytes: row.archive_bytes === null ? undefined : Number(row.archive_bytes),
    archiveUpdatedAt: row.archive_updated_at ?? undefined,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }
}

/** The live-backup predicate: used within BACKUP_EXPIRY_DAYS on the database clock. */
const LIVE = 'last_used_at > now() - make_interval(days => $2)'

/**
 * The backups, backup_media and backup_deletions tables (MSGR-9.1-SERVER,
 * migration 0016). They hold a backup's id, its auth PUBLIC key, its tier,
 * byte counts and timestamps only: the archiveKey and every media key stay on
 * the client. Every age comparison uses the database clock (now()), so tests
 * move time by updating last_used_at.
 */
export class BackupStore {
  constructor(private readonly pool: Pool) {}

  private async tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(client)
      await client.query('COMMIT')
      return result
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  /**
   * Register `publicKey` as the auth key of `backupId`. Idempotent for the
   * same key (and a use, so it refreshes last_used_at). A live backup under a
   * DIFFERENT key is a 'conflict': the server cannot reset a backup, and only
   * a request signed by the registered key (DELETE /v1/backups) frees the id.
   * An expired but not yet swept backup is deleted (its objects queued for
   * deletion now) and the id registered afresh under a new generation.
   */
  async register(backupId: Buffer, publicKey: Buffer): Promise<RegisterBackupResult> {
    return this.tx(async (client) => {
      // ON CONFLICT DO NOTHING first: a concurrent first registration of the
      // same id then waits on the row instead of failing on the primary key.
      const inserted = await client.query(
        'INSERT INTO backups (backup_id, auth_public_key, generation) VALUES ($1, $2, $3) ON CONFLICT (backup_id) DO NOTHING',
        [backupId, publicKey, randomUUID()],
      )
      if ((inserted.rowCount ?? 0) > 0) return 'registered'
      const { rows } = await client.query<{ auth_public_key: Buffer, live: boolean }>(
        `SELECT auth_public_key, ${LIVE} AS live FROM backups WHERE backup_id = $1 FOR UPDATE`,
        [backupId, BACKUP_EXPIRY_DAYS],
      )
      const row = rows[0]
      if (row !== undefined && row.live) {
        if (!row.auth_public_key.equals(publicKey)) return 'conflict'
        await client.query('UPDATE backups SET last_used_at = now() WHERE backup_id = $1', [backupId])
        return 'registered'
      }
      // Expired (or deleted between the two statements): nothing of it is live,
      // and no upload URL issued within the last 180 days can still be open.
      if (row !== undefined) await deleteLocked(client, backupId, 0)
      await client.query(
        'INSERT INTO backups (backup_id, auth_public_key, generation) VALUES ($1, $2, $3)',
        [backupId, publicKey, randomUUID()],
      )
      return 'registered'
    })
  }

  /** The backup, when it exists AND was used within BACKUP_EXPIRY_DAYS; an expired one is gone to clients even before the sweep. */
  async lookup(backupId: Buffer): Promise<BackupRecord | undefined> {
    const { rows } = await this.pool.query<BackupRow>(
      `SELECT ${BACKUP_COLUMNS} FROM backups WHERE backup_id = $1 AND ${LIVE}`,
      [backupId, BACKUP_EXPIRY_DAYS],
    )
    return rows[0] === undefined ? undefined : toRecord(rows[0])
  }

  /** Record a verified use: the 180-day expiry restarts from now. */
  async touch(backupId: Buffer): Promise<void> {
    await this.pool.query('UPDATE backups SET last_used_at = now() WHERE backup_id = $1', [backupId])
  }

  /** Record the signed size of a newly issued archive upload URL; false when the backup is gone. */
  async setArchive(backupId: Buffer, bytes: number): Promise<boolean> {
    const result = await this.pool.query(
      'UPDATE backups SET archive_bytes = $2, archive_updated_at = now() WHERE backup_id = $1',
      [backupId, bytes],
    )
    return (result.rowCount ?? 0) > 0
  }

  /** Set the tier a subscription provider granted; false when the backup is gone. */
  async setTier(backupId: Buffer, tier: BackupTier): Promise<boolean> {
    const result = await this.pool.query('UPDATE backups SET tier = $2 WHERE backup_id = $1', [backupId, tier])
    return (result.rowCount ?? 0) > 0
  }

  /**
   * Record a media object of `size` bytes. An upsert: one mediaId always maps
   * to one object key, so a re-issued URL overwrites the same object instead of
   * storing it twice. False when the backup is gone.
   */
  async issueMedia(backupId: Buffer, mediaId: string, size: number): Promise<boolean> {
    const result = await this.pool.query(
      `INSERT INTO backup_media (backup_id, media_id, size) SELECT backup_id, $2, $3 FROM backups WHERE backup_id = $1
       ON CONFLICT (backup_id, media_id) DO UPDATE SET size = EXCLUDED.size, created_at = now()`,
      [backupId, mediaId, size],
    )
    return (result.rowCount ?? 0) > 0
  }

  /** True when the backup has a media row for `mediaId`. */
  async mediaExists(backupId: Buffer, mediaId: string): Promise<boolean> {
    const { rows } = await this.pool.query('SELECT 1 FROM backup_media WHERE backup_id = $1 AND media_id = $2', [backupId, mediaId])
    return rows.length > 0
  }

  /** The live backup plus its media count and total media bytes. */
  async info(backupId: Buffer): Promise<BackupInfo | undefined> {
    const { rows } = await this.pool.query<BackupRow & { media_count: number, media_bytes: string }>(
      `SELECT ${BACKUP_COLUMNS},
         (SELECT count(*)::int FROM backup_media m WHERE m.backup_id = b.backup_id) AS media_count,
         (SELECT coalesce(sum(size), 0)::bigint FROM backup_media m WHERE m.backup_id = b.backup_id) AS media_bytes
       FROM backups b WHERE backup_id = $1 AND ${LIVE}`,
      [backupId, BACKUP_EXPIRY_DAYS],
    )
    const row = rows[0]
    if (row === undefined) return undefined
    return { ...toRecord(row), mediaCount: row.media_count, mediaBytes: Number(row.media_bytes) }
  }

  /**
   * Delete the backup and every media row in one transaction, queueing each of
   * its object keys in backup_deletions for a re-delete `redeleteAfterSeconds`
   * from now (by default once every upload URL is dead). Returns the keys, for
   * the caller to delete right after the commit; undefined when there is no
   * such backup. `onlyExpired` (the sweep) re-checks the expiry under the row
   * lock, so a backup used since it was listed is kept.
   */
  async deleteBackup(
    backupId: Buffer,
    options: { readonly redeleteAfterSeconds?: number, readonly onlyExpired?: boolean } = {},
  ): Promise<string[] | undefined> {
    return this.tx(async (client) => {
      const { rows } = await client.query<{ live: boolean }>(
        `SELECT ${LIVE} AS live FROM backups WHERE backup_id = $1 FOR UPDATE`,
        [backupId, BACKUP_EXPIRY_DAYS],
      )
      const row = rows[0]
      if (row === undefined || (options.onlyExpired === true && row.live)) return undefined
      return deleteLocked(client, backupId, options.redeleteAfterSeconds ?? BACKUP_UPLOAD_URL_TTL_SECONDS)
    })
  }

  /** Up to `limit` backup ids unused for BACKUP_EXPIRY_DAYS, oldest first. */
  async expiredBackupIds(limit: number): Promise<Buffer[]> {
    const { rows } = await this.pool.query<{ backup_id: Buffer }>(
      `SELECT backup_id FROM backups WHERE last_used_at <= now() - make_interval(days => $1)
       ORDER BY last_used_at LIMIT $2`,
      [BACKUP_EXPIRY_DAYS, limit],
    )
    return rows.map((row) => row.backup_id)
  }

  /** Up to `limit` queued object keys whose re-delete is due, oldest first. */
  async dueDeletions(limit: number): Promise<string[]> {
    const { rows } = await this.pool.query<{ object_key: string }>(
      'SELECT object_key FROM backup_deletions WHERE delete_after <= now() ORDER BY delete_after LIMIT $1',
      [limit],
    )
    return rows.map((row) => row.object_key)
  }

  /** Drop the queued re-deletes for `keys` (their objects are gone); returns how many went. */
  async removeDeletions(keys: readonly string[]): Promise<number> {
    if (keys.length === 0) return 0
    const result = await this.pool.query('DELETE FROM backup_deletions WHERE object_key = ANY($1::text[])', [keys])
    return result.rowCount ?? 0
  }
}

/**
 * Inside a transaction holding the backups row lock: queue every object key of
 * the backup for a re-delete, then delete the row (backup_media cascades).
 * Keys are generation-scoped and a generation is never reused, so a queued
 * re-delete can never hit an object of a later registration.
 */
async function deleteLocked(client: PoolClient, backupId: Buffer, redeleteAfterSeconds: number): Promise<string[]> {
  const { rows } = await client.query<{ generation: string, has_archive: boolean, media_id: string | null }>(
    `SELECT b.generation, b.archive_bytes IS NOT NULL AS has_archive, m.media_id
     FROM backups b LEFT JOIN backup_media m ON m.backup_id = b.backup_id
     WHERE b.backup_id = $1 ORDER BY m.media_id`,
    [backupId],
  )
  const first = rows[0]
  if (first === undefined) return []
  const generation = first.generation
  // Only keys an upload URL was ever issued for: a backup that never uploaded
  // (or a deployment without an object store) queues nothing, so the sweep
  // never retries a delete the store cannot have anything for.
  const keys = first.has_archive ? [backupArchiveObjectKey(generation)] : []
  for (const row of rows) if (row.media_id !== null) keys.push(backupMediaObjectKey(generation, row.media_id))
  if (keys.length > 0) {
    await client.query(
      `INSERT INTO backup_deletions (object_key, delete_after)
       SELECT key, now() + make_interval(secs => $2) FROM unnest($1::text[]) AS key
       ON CONFLICT (object_key) DO UPDATE SET delete_after = GREATEST(backup_deletions.delete_after, EXCLUDED.delete_after)`,
      [keys, redeleteAfterSeconds],
    )
  }
  await client.query('DELETE FROM backups WHERE backup_id = $1', [backupId])
  return keys
}
