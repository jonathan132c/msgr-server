import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import type { FastifyBaseLogger, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../accounts/account-store.js'
import { runMigrations } from '../db/migrate.js'
import { InMemoryObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { ATTACHMENT_EXPIRY_DAYS, attachmentObjectKey } from './attachment-store.js'
import { startAttachmentSweep, sweepExpiredAttachmentsOnce } from './sweep.js'

const DB_SUITE = 'attachment expiry sweep (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

function basic(aci: string, password: string): string {
  return `Basic ${Buffer.from(`${aci}.1:${password}`).toString('base64')}`
}

/** Reject after `ms` naming what never happened: every wait below is bounded. */
function timeout(what: string, ms = 5000): Promise<never> {
  return new Promise<never>((_, reject) => setTimeout(() => reject(new Error(what)), ms))
}

describe('startAttachmentSweep', () => {
  it('runs the sweep on its interval and stops when told', async () => {
    let ran!: (sql: string) => void
    const firstRun = new Promise<string>((resolve) => {
      ran = resolve
    })
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes('FROM attachments')) ran(sql)
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool
    let deletes = 0
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startAttachmentSweep(fakePool, { deleteObject: async () => { deletes += 1 } }, 5, app.log)
    // Wait on the sweep's own signal (its first attachments query), bounded, never a fixed sleep.
    const sql = await Promise.race([firstRun, timeout('sweep never ran')])
    sweep.stop()
    expect(sql).toContain('created_at <= now()')
    // Nothing expired: no object delete is even tried.
    expect(deletes).toBe(0)
  })

  it('logs a failed sweep instead of throwing', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const failingPool = { query: async () => Promise.reject(new Error('db down')) } as unknown as Pool
    const sweep = startAttachmentSweep(failingPool, { deleteObject: async () => undefined }, 5, app.log)
    try {
      await capture.waitFor('sweep failure line', (l) => l['msg'] === 'attachment sweep failed')
    } finally {
      sweep.stop()
    }
  })

  it('skips a tick while a sweep is still in flight (MSGR-11.6-SERVER)', async () => {
    const id = randomUUID()
    let selects = 0
    let secondSelect!: () => void
    const secondSelectSeen = new Promise<void>((resolve) => {
      secondSelect = resolve
    })
    const fakePool = {
      query: async (sql: string) => {
        if (sql.startsWith('SELECT id FROM attachments')) {
          selects += 1
          if (selects === 2) secondSelect()
          return selects === 1 ? { rows: [{ id }], rowCount: 1 } : { rows: [], rowCount: 0 }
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
    const sweep = startAttachmentSweep(fakePool, {
      deleteObject: async () => {
        deletes += 1
        firstDelete()
        await held
      },
    }, 5, app.log)
    try {
      await Promise.race([firstDeleteSeen, timeout('first object delete never started')])
      // Later ticks fire while the delete is held open: each must be skipped, not run alongside.
      await capture.waitFor('skip line', (l) => l['msg'] === 'attachment sweep still running; skipping tick')
      expect(selects).toBe(1)
      expect(deletes).toBe(1)
      // Once the sweep finishes, the guard is released and a later tick sweeps again.
      release()
      await Promise.race([secondSelectSeen, timeout('no sweep after the in-flight one finished')])
      expect(deletes).toBe(1)
    } finally {
      release()
      sweep.stop()
    }
  })

  it('a failed sweep releases the guard so the next tick retries (MSGR-11.6-SERVER)', async () => {
    let calls = 0
    let retried!: () => void
    const retriedSeen = new Promise<void>((resolve) => {
      retried = resolve
    })
    const failingPool = {
      query: async () => {
        calls += 1
        if (calls === 2) retried()
        return Promise.reject(new Error('db down'))
      },
    } as unknown as Pool
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const sweep = startAttachmentSweep(failingPool, { deleteObject: async () => undefined }, 5, app.log)
    try {
      await Promise.race([retriedSeen, timeout('a failed sweep never let the next tick run')])
    } finally {
      sweep.stop()
    }
  })

  it('keeps the row of an object whose delete failed, logging the attachment id', async () => {
    const id = randomUUID()
    const removed: unknown[] = []
    const fakePool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('SELECT id FROM attachments')) return { rows: [{ id }], rowCount: 1 }
        if (sql.startsWith('DELETE FROM attachments')) removed.push(params[0])
        return { rows: [], rowCount: 0 }
      },
    } as unknown as Pool
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const deleted = await sweepExpiredAttachmentsOnce(fakePool, { deleteObject: async () => Promise.reject(new Error('store down')) }, app.log)
    expect(deleted).toBe(0)
    // remove() short-circuits on an empty id list, so no row was deleted.
    expect(removed).toEqual([])
    const line = await capture.waitFor('delete failure line', (l) => l['msg'] === 'attachment object delete failed')
    expect(line['attachmentId']).toBe(id)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_attachment_sweep'
  let pool: Pool
  let accounts: AccountStore
  let objects: InMemoryObjectStore

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    accounts = new AccountStore(pool, testConfig())
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts, attachments CASCADE')
    objects = new InMemoryObjectStore()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: objects })
  })

  async function account(e164: string): Promise<string> {
    const result = await accounts.register({
      sessionId: await insertVerifiedSession(pool, e164),
      identityKey: Buffer.from([5, ...Array.from({ length: 32 }, (_, i) => i)]),
      registrationId: 1,
      deviceName: 'test',
      devicePassword: PASSWORD,
    })
    if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
    return result.aci
  }

  /** upload-url through the app, then the client's PUT of `bytes`; returns the attachment id. */
  async function upload(aci: string, bytes: Buffer): Promise<string> {
    const res = await app?.inject({ method: 'POST', url: '/v1/attachments/upload-url', payload: { contentLength: bytes.length }, headers: { authorization: basic(aci, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const body = res?.json() as { attachmentId: string, uploadUrl: string }
    expect(objects.putViaUploadUrl(body.uploadUrl, bytes)).toBe('stored')
    return body.attachmentId
  }

  function log(): FastifyBaseLogger {
    if (app === undefined) throw new Error('app not built')
    return app.log
  }

  async function age(id: string, days: number): Promise<void> {
    await pool.query('UPDATE attachments SET created_at = now() - make_interval(days => $2) WHERE id = $1', [id, days])
  }

  async function rows(id: string): Promise<number> {
    const { rows: found } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM attachments WHERE id = $1', [id])
    return found[0]?.n ?? 0
  }

  async function downloadStatus(aci: string, id: string): Promise<number | undefined> {
    const res = await app?.inject({ method: 'GET', url: `/v1/attachments/${id}/download-url`, headers: { authorization: basic(aci, PASSWORD) } })
    return res?.statusCode
  }

  it('AC2: an attachment older than 45 days loses its object and its row, and download-url is 404; a 44-day one stays', async () => {
    const aci = await account('+15550510001')
    const expired = await upload(aci, Buffer.from('expired-ciphertext'))
    const kept = await upload(aci, Buffer.from('kept-ciphertext'))
    await age(expired, ATTACHMENT_EXPIRY_DAYS + 1)
    await age(kept, ATTACHMENT_EXPIRY_DAYS - 1)
    expect(objects.keys()).toEqual([attachmentObjectKey(expired), attachmentObjectKey(kept)].sort())

    expect(await sweepExpiredAttachmentsOnce(pool, objects, log())).toBe(1)

    expect(objects.keys()).toEqual([attachmentObjectKey(kept)])
    expect(await rows(expired)).toBe(0)
    expect(await rows(kept)).toBe(1)
    expect(await downloadStatus(aci, expired)).toBe(404)
    const res = await app?.inject({ method: 'GET', url: `/v1/attachments/${kept}/download-url`, headers: { authorization: basic(aci, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const { downloadUrl } = res?.json() as { downloadUrl: string }
    expect(objects.getViaUrl(downloadUrl)?.toString()).toBe('kept-ciphertext')
  })

  it('a failed object delete keeps the row so the next sweep retries it', async () => {
    const aci = await account('+15550510002')
    const id = await upload(aci, Buffer.from('ciphertext'))
    await age(id, ATTACHMENT_EXPIRY_DAYS + 1)
    expect(await sweepExpiredAttachmentsOnce(pool, { deleteObject: async () => Promise.reject(new Error('store down')) }, log())).toBe(0)
    expect(await rows(id)).toBe(1)
    expect(await sweepExpiredAttachmentsOnce(pool, objects, log())).toBe(1)
    expect(await rows(id)).toBe(0)
    expect(objects.keys()).toEqual([])
  })
})
