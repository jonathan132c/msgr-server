import { randomBytes } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { announceDbSkip, resetSchema, scratchPool, testDbUrl } from '../testing/fixtures.js'
import {
  BACKUP_EXPIRY_DAYS,
  BACKUP_UPLOAD_URL_TTL_SECONDS,
  BackupStore,
  backupArchiveObjectKey,
  backupMediaObjectKey,
} from './backup-store.js'

const DB_SUITE = 'backup store (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

function publicKey(): Buffer {
  return Buffer.from(PrivateKey.generate().getPublicKey().serialize())
}

describe('object keys (MSGR-9.1-SERVER)', () => {
  it('derive from the generation, under the prefixes the object store caps', () => {
    expect(backupArchiveObjectKey('g')).toBe('backups/g/archive')
    expect(backupMediaObjectKey('g', 'att-1')).toBe('backup-media/g/att-1')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_backup_store'
  let pool: Pool
  let store: BackupStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    store = new BackupStore(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE backups, backup_media, backup_deletions CASCADE')
  })

  async function age(id: Buffer, days: number): Promise<void> {
    await pool.query('UPDATE backups SET last_used_at = now() - make_interval(days => $2) WHERE backup_id = $1', [id, days])
  }

  async function deletions(): Promise<Array<{ object_key: string, due_in: number }>> {
    const { rows } = await pool.query<{ object_key: string, due_in: number }>(
      'SELECT object_key, round(extract(epoch FROM delete_after - now()))::int AS due_in FROM backup_deletions ORDER BY object_key',
    )
    return rows
  }

  it('registers a new backup on the free tier, idempotently for the same key, and refuses a different key', async () => {
    const id = randomBytes(16)
    const key = publicKey()
    expect(await store.register(id, key)).toBe('registered')
    const first = await store.lookup(id)
    expect(first).toMatchObject({ tier: 'free', archiveBytes: undefined })
    expect(first?.publicKey.equals(key)).toBe(true)
    expect(await store.register(id, key)).toBe('registered')
    expect((await store.lookup(id))?.generation).toBe(first?.generation)
    expect(await store.register(id, publicKey())).toBe('conflict')
    expect((await store.lookup(id))?.publicKey.equals(key)).toBe(true)
  })

  it('treats a backup unused for 180 days as gone (database clock) and lets the id be registered afresh', async () => {
    const id = randomBytes(16)
    expect(await store.register(id, publicKey())).toBe('registered')
    const old = await store.lookup(id)
    await store.setArchive(id, 10)
    await age(id, BACKUP_EXPIRY_DAYS - 1)
    expect(await store.lookup(id)).toBeDefined()
    await age(id, BACKUP_EXPIRY_DAYS + 1)
    expect(await store.lookup(id)).toBeUndefined()
    expect(await store.info(id)).toBeUndefined()
    expect(await store.expiredBackupIds(10)).toEqual([id])

    // Even under a different key: nothing of the expired backup is live.
    expect(await store.register(id, publicKey())).toBe('registered')
    const fresh = await store.lookup(id)
    expect(fresh?.generation).not.toBe(old?.generation)
    expect(fresh?.archiveBytes).toBeUndefined()
    // The old archive is queued for deletion, due now.
    const queued = await deletions()
    expect(queued.map((r) => r.object_key)).toEqual([backupArchiveObjectKey(old?.generation ?? '')])
    expect(await store.dueDeletions(10)).toEqual([backupArchiveObjectKey(old?.generation ?? '')])
  })

  it('touch() restarts the 180-day expiry', async () => {
    const id = randomBytes(16)
    await store.register(id, publicKey())
    await age(id, BACKUP_EXPIRY_DAYS - 1)
    await store.touch(id)
    expect(await store.expiredBackupIds(10)).toEqual([])
    const record = await store.lookup(id)
    expect(Date.now() - (record?.lastUsedAt.getTime() ?? 0)).toBeLessThan(60_000)
  })

  it('stores archive sizes past int4 (bigint) and sums media sizes in info()', async () => {
    const id = randomBytes(16)
    await store.register(id, publicKey())
    expect(await store.setTier(id, 'paid')).toBe(true)
    expect(await store.setArchive(id, 5_368_709_120)).toBe(true)
    expect(await store.issueMedia(id, 'a', 100)).toBe(true)
    expect(await store.issueMedia(id, 'b', 50)).toBe(true)
    // Re-issuing the same mediaId is one row, sized by the latest URL.
    expect(await store.issueMedia(id, 'a', 120)).toBe(true)
    const info = await store.info(id)
    expect(info).toMatchObject({ tier: 'paid', archiveBytes: 5_368_709_120, mediaCount: 2, mediaBytes: 170 })
    expect(info?.archiveUpdatedAt).toBeInstanceOf(Date)
    expect(await store.mediaExists(id, 'a')).toBe(true)
    expect(await store.mediaExists(id, 'c')).toBe(false)
    expect(await store.issueMedia(randomBytes(16), 'a', 1)).toBe(false)
    expect(await store.setArchive(randomBytes(16), 1)).toBe(false)
  })

  it('deleteBackup removes the backup and its media in one go, returning every object key and queuing each for a re-delete after the upload-URL TTL', async () => {
    const id = randomBytes(16)
    await store.register(id, publicKey())
    const generation = (await store.lookup(id))?.generation ?? ''
    await store.setArchive(id, 3)
    await store.issueMedia(id, 'm-2', 1)
    await store.issueMedia(id, 'm-1', 1)

    const keys = await store.deleteBackup(id)
    expect(keys).toEqual([backupArchiveObjectKey(generation), backupMediaObjectKey(generation, 'm-1'), backupMediaObjectKey(generation, 'm-2')])
    expect(await store.lookup(id)).toBeUndefined()
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM backup_media')
    expect(rows).toEqual([{ n: 0 }])
    const queued = await deletions()
    expect(queued.map((r) => r.object_key)).toEqual([...(keys ?? [])].sort())
    for (const row of queued) expect(Math.abs(row.due_in - BACKUP_UPLOAD_URL_TTL_SECONDS)).toBeLessThanOrEqual(5)
    // Not due yet.
    expect(await store.dueDeletions(10)).toEqual([])
    // A second delete finds nothing.
    expect(await store.deleteBackup(id)).toBeUndefined()
  })

  it('a backup that never issued an upload URL queues nothing on delete', async () => {
    const id = randomBytes(16)
    await store.register(id, publicKey())
    expect(await store.deleteBackup(id)).toEqual([])
    expect(await deletions()).toEqual([])
  })

  it('onlyExpired keeps a backup that is still live', async () => {
    const id = randomBytes(16)
    await store.register(id, publicKey())
    expect(await store.deleteBackup(id, { onlyExpired: true })).toBeUndefined()
    expect(await store.lookup(id)).toBeDefined()
    await age(id, BACKUP_EXPIRY_DAYS + 1)
    expect(await store.deleteBackup(id, { onlyExpired: true, redeleteAfterSeconds: 0 })).toEqual([])
  })

  it('removeDeletions drops only the named rows', async () => {
    await pool.query(`INSERT INTO backup_deletions (object_key, delete_after) VALUES ('backups/a/archive', now()), ('backups/b/archive', now())`)
    expect(await store.removeDeletions([])).toBe(0)
    expect(await store.removeDeletions(['backups/a/archive'])).toBe(1)
    expect(await store.dueDeletions(10)).toEqual(['backups/b/archive'])
  })
})
