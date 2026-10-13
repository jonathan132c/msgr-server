import { randomBytes } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import type { Pool } from 'pg'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import { InMemoryObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { newBackupIdentity, signedRequest } from '../testing/backup-signing.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { BACKUP_EXPIRY_DAYS, BackupStore, backupArchiveObjectKey, backupMediaObjectKey } from './backup-store.js'
import { startBackupSweep, sweepBackupsOnce } from './sweep.js'

const DB_SUITE = 'backup sweep (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

/** Reject after `ms` naming what never happened: every wait below is bounded. */
function timeout(what: string, ms = 5000): Promise<never> {
  return new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms))
}

describe('startBackupSweep', () => {
  it('runs on its interval, logs a failed sweep instead of throwing, and stops when told', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const failingPool = { query: async () => Promise.reject(new Error('db down')) } as unknown as Pool
    const sweep = startBackupSweep(failingPool, { deleteObject: async () => undefined }, 5, app.log)
    try {
      await capture.waitFor('sweep failure line', (l) => l['msg'] === 'backup sweep failed')
    } finally {
      sweep.stop()
    }
  })

  it('skips a tick while a sweep is still in flight', async () => {
    let dueReads = 0
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes('FROM backup_deletions WHERE delete_after')) {
          dueReads += 1
          return dueReads === 1 ? { rows: [{ object_key: 'backups/g/archive' }], rowCount: 1 } : { rows: [], rowCount: 0 }
        }
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool
    let deletes = 0
    let firstDelete!: () => void
    const firstDeleteSeen = new Promise<void>((resolve) => {
      firstDelete = resolve
    })
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const sweep = startBackupSweep(fakePool, {
      deleteObject: async () => {
        deletes += 1
        firstDelete()
        await held
      },
    }, 5, app.log)
    try {
      await Promise.race([firstDeleteSeen, timeout('first object delete never started')])
      await capture.waitFor('skip line', (l) => l['msg'] === 'backup sweep still running; skipping tick')
      expect(dueReads).toBe(1)
      expect(deletes).toBe(1)
    } finally {
      release()
      sweep.stop()
    }
  })

  it('keeps the queued row of an object whose delete failed, logging its key', async () => {
    const removed: unknown[] = []
    const fakePool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.includes('FROM backup_deletions WHERE delete_after')) return { rows: [{ object_key: 'backups/g/archive' }], rowCount: 1 }
        if (sql.startsWith('DELETE FROM backup_deletions')) removed.push(params[0])
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const result = await sweepBackupsOnce(fakePool, { deleteObject: async () => Promise.reject(new Error('store down')) }, app.log)
    expect(result).toEqual({ expired: 0, objects: 0 })
    expect(removed).toEqual([])
    const line = await capture.waitFor('delete failure line', (l) => l['msg'] === 'backup object delete failed')
    expect(line['objectKey']).toBe('backups/g/archive')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_backup_sweep'
  let pool: Pool
  let store: BackupStore
  let objects: InMemoryObjectStore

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
    objects = new InMemoryObjectStore()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: objects })
  })

  function log(): FastifyBaseLogger {
    if (app === undefined) throw new Error('app not built')
    return app.log
  }

  /** A backup with an uploaded archive and (paid) one media object, through the store and the object store. */
  async function backupWithObjects(): Promise<{ id: Buffer, generation: string, keys: string[] }> {
    const id = randomBytes(16)
    await store.register(id, Buffer.from(PrivateKey.generate().getPublicKey().serialize()))
    const generation = (await store.lookup(id))?.generation ?? ''
    const keys = [backupArchiveObjectKey(generation), backupMediaObjectKey(generation, 'm')]
    await store.setTier(id, 'paid')
    await store.setArchive(id, 3)
    await store.issueMedia(id, 'm', 3)
    for (const key of keys) expect(objects.putViaUploadUrl(objects.signedUploadUrl(key, 3, 60).url, Buffer.from('abc'))).toBe('stored')
    return { id, generation, keys }
  }

  it('deletes a backup unused for 180 days: its objects, its rows and its queued deletions; a live one stays', async () => {
    const expired = await backupWithObjects()
    const live = await backupWithObjects()
    await pool.query('UPDATE backups SET last_used_at = now() - make_interval(days => $2) WHERE backup_id = $1', [expired.id, BACKUP_EXPIRY_DAYS + 1])

    expect(await sweepBackupsOnce(pool, objects, log())).toEqual({ expired: 1, objects: 2 })

    expect(objects.keys()).toEqual([...live.keys].sort())
    expect(await store.lookup(live.id)).toBeDefined()
    const { rows } = await pool.query<{ b: number, d: number }>(
      'SELECT (SELECT count(*)::int FROM backups) AS b, (SELECT count(*)::int FROM backup_deletions) AS d',
    )
    expect(rows).toEqual([{ b: 1, d: 0 }])
  })

  it('a failed object delete keeps the queued row so the next sweep retries it', async () => {
    const { id, keys } = await backupWithObjects()
    await pool.query('UPDATE backups SET last_used_at = now() - make_interval(days => $2) WHERE backup_id = $1', [id, BACKUP_EXPIRY_DAYS + 1])
    expect(await sweepBackupsOnce(pool, { deleteObject: async () => Promise.reject(new Error('store down')) }, log())).toEqual({ expired: 1, objects: 0 })
    expect((await store.dueDeletions(10)).sort()).toEqual([...keys].sort())
    expect(await sweepBackupsOnce(pool, objects, log())).toEqual({ expired: 0, objects: 2 })
    expect(objects.keys()).toEqual([])
  })

  it('MSGR-9.1 AC3: an archive a still-live upload URL re-creates after DELETE is removed again once the re-delete falls due', async () => {
    const clock = { t: Date.now() }
    const me = newBackupIdentity()
    const res = await app?.inject({ method: 'PUT', url: '/v1/backups/auth', headers: { 'x-backup-id': me.idHeader }, payload: { publicKey: me.publicKeyBase64 } })
    expect(res?.statusCode).toBe(204)
    const send = async (method: 'POST' | 'DELETE', url: string, body?: unknown) => {
      const request = signedRequest(me, method, url, clock.t, body)
      return app?.inject({ method, url, headers: request.headers, ...(request.payload === undefined ? {} : { payload: request.payload }) })
    }
    const upload = (await send('POST', '/v1/backups/upload-url', { contentLength: 4 }))?.json() as { uploadUrl: string }
    expect((await send('DELETE', '/v1/backups'))?.statusCode).toBe(204)
    expect(objects.keys()).toEqual([])

    // The URL issued before the DELETE is still alive: a late PUT lands.
    expect(objects.putViaUploadUrl(upload.uploadUrl, Buffer.from('late'))).toBe('stored')
    expect(objects.keys()).toHaveLength(1)
    // Not yet due: the sweep leaves it (the URL could still be used again).
    expect(await sweepBackupsOnce(pool, objects, log())).toEqual({ expired: 0, objects: 0 })
    // Once every URL for the key is dead, the queued re-delete removes it.
    await pool.query("UPDATE backup_deletions SET delete_after = now() - interval '1 second'")
    expect(await sweepBackupsOnce(pool, objects, log())).toEqual({ expired: 0, objects: 1 })
    expect(objects.keys()).toEqual([])
  })
})
