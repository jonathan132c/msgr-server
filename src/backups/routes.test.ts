import { randomUUID } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { runMigrations } from '../db/migrate.js'
import {
  BACKUP_ARCHIVE_MAX_BYTES,
  BACKUP_FREE_ARCHIVE_MAX_BYTES,
  BACKUP_MEDIA_MAX_BYTES,
  InMemoryObjectStore,
  UnconfiguredObjectStore,
} from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { newBackupIdentity, signedRequest } from '../testing/backup-signing.js'
import type { BackupIdentity, SignOptions, SignedRequest } from '../testing/backup-signing.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { backupArchiveObjectKey, backupMediaObjectKey } from './backup-store.js'
import type { BackupInfo, BackupRecord, BackupTier, RegisterBackupResult } from './backup-store.js'
import { BACKUP_DOWNLOAD_URL_TTL_SECONDS, registerBackupRoutes } from './routes.js'
import type { BackupRouteDeps } from './routes.js'
import { StubSubscriptionProvider } from './subscriptions.js'
import type { Entitlement, SubscriptionProvider } from './subscriptions.js'

const DB_SUITE = 'backup routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const AUTH = '/v1/backups/auth'
const UPLOAD = '/v1/backups/upload-url'
const MEDIA_UPLOAD = '/v1/backups/media/upload-url'
const INFO = '/v1/backups/info'
const TIER = '/v1/backups/tier'
const BACKUPS = '/v1/backups'
const SIX_MINUTES = 6 * 60 * 1000

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface UploadBody {
  uploadUrl: string
  uploadHeaders: Record<string, string>
}

/** A clock the test moves by hand. */
function fakeClock(start = Date.UTC(2026, 9, 12, 9, 0, 0)): { now: () => number, advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

function hex(id: Buffer): string {
  return id.toString('hex')
}

/**
 * BackupStore's contract over Maps, for the route tests that need no database
 * (the DB suite below runs the same flows against the real store).
 */
type BackupsPort = BackupRouteDeps['backups']

class FakeBackups implements BackupsPort {
  readonly rows = new Map<string, { publicKey: Buffer, generation: string, tier: BackupTier, archiveBytes?: number, media: Map<string, number> }>()
  readonly calls: string[] = []

  async register(backupId: Buffer, publicKey: Buffer): Promise<RegisterBackupResult> {
    const row = this.rows.get(hex(backupId))
    if (row !== undefined) return row.publicKey.equals(publicKey) ? 'registered' : 'conflict'
    this.rows.set(hex(backupId), { publicKey, generation: randomUUID(), tier: 'free', media: new Map() })
    return 'registered'
  }

  async lookup(backupId: Buffer): Promise<BackupRecord | undefined> {
    const row = this.rows.get(hex(backupId))
    if (row === undefined) return undefined
    const at = new Date(0)
    return { backupId, publicKey: row.publicKey, generation: row.generation, tier: row.tier, archiveBytes: row.archiveBytes, archiveUpdatedAt: undefined, createdAt: at, lastUsedAt: at }
  }

  async touch(): Promise<void> {
    this.calls.push('touch')
  }

  async setArchive(backupId: Buffer, bytes: number): Promise<boolean> {
    this.calls.push(`setArchive ${bytes}`)
    const row = this.rows.get(hex(backupId))
    if (row === undefined) return false
    row.archiveBytes = bytes
    return true
  }

  async setTier(backupId: Buffer, tier: BackupTier): Promise<boolean> {
    const row = this.rows.get(hex(backupId))
    if (row === undefined) return false
    row.tier = tier
    return true
  }

  async issueMedia(backupId: Buffer, mediaId: string, size: number): Promise<boolean> {
    const row = this.rows.get(hex(backupId))
    if (row === undefined) return false
    row.media.set(mediaId, size)
    return true
  }

  async mediaExists(backupId: Buffer, mediaId: string): Promise<boolean> {
    return this.rows.get(hex(backupId))?.media.has(mediaId) ?? false
  }

  async info(backupId: Buffer): Promise<BackupInfo | undefined> {
    const record = await this.lookup(backupId)
    const row = this.rows.get(hex(backupId))
    if (record === undefined || row === undefined) return undefined
    return { ...record, mediaCount: row.media.size, mediaBytes: [...row.media.values()].reduce((a, b) => a + b, 0) }
  }

  async deleteBackup(backupId: Buffer): Promise<string[] | undefined> {
    const row = this.rows.get(hex(backupId))
    if (row === undefined) return undefined
    this.rows.delete(hex(backupId))
    const keys = row.archiveBytes === undefined ? [] : [backupArchiveObjectKey(row.generation)]
    for (const mediaId of row.media.keys()) keys.push(backupMediaObjectKey(row.generation, mediaId))
    return keys
  }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('backup routes over a fake store (no database)', () => {
  interface HarnessOptions {
    readonly objects?: ObjectStore
    readonly subscriptions?: SubscriptionProvider
  }

  let clock: ReturnType<typeof fakeClock>
  let backups: FakeBackups
  let objects: ObjectStore
  let me: BackupIdentity

  /** The routes with buildApp's strict ajv and error envelope. */
  function harness(options: HarnessOptions = {}): FastifyInstance {
    objects = options.objects ?? new InMemoryObjectStore({ now: clock.now })
    const built = Fastify({
      logger: false,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation !== undefined ? 400 : (error.statusCode ?? 500)
      return reply.status(status).send({ error: { code: status === 400 ? (error.validation === undefined ? (error.code ?? 'BAD_REQUEST') : 'VALIDATION_FAILED') : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    registerBackupRoutes(built, {
      backups,
      objects,
      subscriptions: options.subscriptions ?? new StubSubscriptionProvider(),
      now: clock.now,
    })
    return built
  }

  beforeEach(() => {
    clock = fakeClock()
    backups = new FakeBackups()
    me = newBackupIdentity()
  })

  function send(request: SignedRequest) {
    if (app === undefined) throw new Error('app not built')
    return app.inject({ method: request.method, url: request.url, headers: request.headers, ...(request.payload === undefined ? {} : { payload: request.payload }) })
  }

  function signed(method: SignedRequest['method'], url: string, body?: unknown, options: SignOptions = {}, at = clock.now()) {
    return send(signedRequest(me, method, url, at, body, options))
  }

  async function register(identity: BackupIdentity = me): Promise<void> {
    const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': identity.idHeader }, payload: { publicKey: identity.publicKeyBase64 } })
    expect(res?.statusCode).toBe(204)
  }

  describe('AC1: the contract signature', () => {
    beforeEach(async () => {
      app = harness()
      await register()
    })

    it('accepts a request signed by the registered key over the canonical string', async () => {
      const res = await signed('POST', UPLOAD, { contentLength: 1 })
      expect(res.statusCode).toBe(200)
      expect(backups.calls).toEqual(['touch', 'setArchive 1'])
    })

    it('refuses the same request signed by a different key: 401', async () => {
      const res = await signed('POST', UPLOAD, { contentLength: 1 }, { signWith: PrivateKey.generate() })
      expect(res.statusCode).toBe(401)
      expect(backups.calls).toEqual([])
    })

    it('refuses a request whose body differs from the signed one: 401', async () => {
      const res = await signed('POST', UPLOAD, { contentLength: 2 }, { signedBody: JSON.stringify({ contentLength: 1 }) })
      expect(res.statusCode).toBe(401)
      expect(backups.calls).toEqual([])
    })

    it('refuses a correctly signed request whose timestamp is 6 minutes old, or 6 minutes ahead: 401', async () => {
      expect((await signed('POST', UPLOAD, { contentLength: 1 }, {}, clock.now() - SIX_MINUTES)).statusCode).toBe(401)
      expect((await signed('POST', UPLOAD, { contentLength: 1 }, {}, clock.now() + SIX_MINUTES)).statusCode).toBe(401)
      // The window edge itself is inside.
      expect((await signed('POST', UPLOAD, { contentLength: 1 }, {}, clock.now() - 300_000)).statusCode).toBe(200)
    })

    it('refuses a signature over another path or method: 401', async () => {
      expect((await signed('GET', INFO, undefined, { signedPath: '/v1/backups/infox' })).statusCode).toBe(401)
      expect((await signed('DELETE', BACKUPS, undefined, { signedMethod: 'GET' })).statusCode).toBe(401)
      expect(backups.rows.size).toBe(1)
    })

    it('signs body-less GET and DELETE over the empty-body hash, even with a JSON content type', async () => {
      expect((await signed('GET', INFO)).statusCode).toBe(200)
      const request = signedRequest(me, 'DELETE', BACKUPS, clock.now())
      const res = await send({ ...request, headers: { ...request.headers, 'content-type': 'application/json' } })
      expect(res.statusCode).toBe(204)
    })

    it('answers every kind of signature failure with one identical 401 body', async () => {
      const good = signedRequest(me, 'GET', INFO, clock.now())
      const without = (name: string) => Object.fromEntries(Object.entries(good.headers).filter(([key]) => key !== name))
      const variants: Array<Record<string, string>> = [
        {},
        without('x-backup-id'),
        without('x-backup-timestamp'),
        without('x-backup-signature'),
        { ...good.headers, 'x-backup-id': 'not base64!' },
        { ...good.headers, 'x-backup-id': Buffer.alloc(15).toString('base64') },
        { ...good.headers, 'x-backup-timestamp': '12e5' },
        { ...good.headers, 'x-backup-timestamp': String(clock.now() - SIX_MINUTES) },
        { ...good.headers, 'x-backup-signature': Buffer.alloc(63).toString('base64') },
        { ...good.headers, 'x-backup-signature': Buffer.alloc(64).toString('base64') },
      ]
      const bodies = new Set<string>()
      for (const headers of variants) {
        const res = await app?.inject({ method: 'GET', url: INFO, headers })
        expect(res?.statusCode, JSON.stringify(headers)).toBe(401)
        const { error } = res?.json() as ErrorBody
        bodies.add(`${error.code}|${error.message}`)
      }
      expect([...bodies]).toEqual(['UNAUTHORIZED|invalid credentials'])
    })

    it('never accepts a device Basic credential in place of a signature', async () => {
      const basic = `Basic ${Buffer.from(`${randomUUID()}.1:device-password-0123456789abcdef`).toString('base64')}`
      const res = await app?.inject({ method: 'GET', url: INFO, headers: { authorization: basic } })
      expect(res?.statusCode).toBe(401)
    })

    it('answers 404 to a well-formed, fresh request for a backupId nobody registered', async () => {
      const stranger = newBackupIdentity()
      const res = await send(signedRequest(stranger, 'GET', INFO, clock.now()))
      expect(res.statusCode).toBe(404)
      expect((res.json() as ErrorBody).error.code).toBe('NOT_FOUND')
    })

    it('refuses a body that is not JSON with a 400', async () => {
      const request = signedRequest(me, 'POST', UPLOAD, clock.now(), { contentLength: 1 })
      const res = await send({ ...request, payload: '{"contentLength":' })
      expect(res.statusCode).toBe(400)
    })
  })

  describe('AC2: tier caps on the archive upload URL', () => {
    beforeEach(async () => {
      app = harness()
      await register()
    })

    it('free tier: 100 MiB + 1 byte is 413 and nothing is recorded; exactly 100 MiB is signed', async () => {
      const over = await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })
      expect(over.statusCode).toBe(413)
      expect((over.json() as ErrorBody).error.code).toBe('PAYLOAD_TOO_LARGE')
      expect(backups.calls).toEqual(['touch'])
      expect(backups.rows.get(hex(me.backupId))?.archiveBytes).toBeUndefined()

      const at = await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES })
      expect(at.statusCode).toBe(200)
      const body = at.json() as UploadBody
      expect(body.uploadHeaders).toEqual({ 'content-length': '104857600' })
      const generation = backups.rows.get(hex(me.backupId))?.generation ?? ''
      expect(new URL(body.uploadUrl).pathname).toBe(`/${backupArchiveObjectKey(generation)}`)
    })

    it('paid tier: 100 MiB + 1 byte is signed, 5 GiB + 1 byte is 413', async () => {
      const tier = await signed('PUT', TIER, { tier: 'paid' })
      expect(tier.statusCode).toBe(200)
      expect(tier.json()).toEqual({ tier: 'paid' })
      expect((await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })).statusCode).toBe(200)
      expect((await signed('POST', UPLOAD, { contentLength: BACKUP_ARCHIVE_MAX_BYTES })).statusCode).toBe(200)
      expect((await signed('POST', UPLOAD, { contentLength: BACKUP_ARCHIVE_MAX_BYTES + 1 })).statusCode).toBe(413)
    })

    it('a zero-byte or fractional length is a 400', async () => {
      expect((await signed('POST', UPLOAD, { contentLength: 0 })).statusCode).toBe(400)
      expect((await signed('POST', UPLOAD, { contentLength: 1.5 })).statusCode).toBe(400)
    })
  })

  describe('PUT /v1/backups/auth', () => {
    beforeEach(() => {
      app = harness()
    })

    it('is idempotent for the same key and 409 for a different one: the server cannot reset a backup', async () => {
      await register()
      await register()
      const thief = newBackupIdentity()
      const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': me.idHeader }, payload: { publicKey: thief.publicKeyBase64 } })
      expect(res?.statusCode).toBe(409)
      expect((res?.json() as ErrorBody).error.code).toBe('BACKUP_EXISTS')
      expect(backups.rows.get(hex(me.backupId))?.publicKey.toString('base64')).toBe(me.publicKeyBase64)
    })

    it.each([
      ['a 32-byte key', Buffer.alloc(32, 7).toString('base64')],
      ['a 33-byte key with the wrong type byte', Buffer.concat([Buffer.from([6]), Buffer.alloc(32, 7)]).toString('base64')],
      ['url-safe base64', Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 0xff)]).toString('base64url')],
    ])('refuses %s with a 400', async (_label, publicKey) => {
      const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': me.idHeader }, payload: { publicKey } })
      expect(res?.statusCode).toBe(400)
      expect(backups.rows.size).toBe(0)
    })

    it('refuses a missing or malformed X-Backup-Id with a 400', async () => {
      expect((await app?.inject({ method: 'PUT', url: AUTH, payload: { publicKey: me.publicKeyBase64 } }))?.statusCode).toBe(400)
      const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': Buffer.alloc(8).toString('base64') }, payload: { publicKey: me.publicKeyBase64 } })
      expect(res?.statusCode).toBe(400)
      expect(backups.rows.size).toBe(0)
    })
  })

  describe('media, tier and info', () => {
    it('refuses a media upload URL on the free tier (403) and signs one, idempotently, on the paid tier', async () => {
      app = harness()
      await register()
      const free = await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-1', contentLength: 10 })
      expect(free.statusCode).toBe(403)
      expect((free.json() as ErrorBody).error.code).toBe('PAID_TIER_REQUIRED')

      expect((await signed('PUT', TIER, { tier: 'paid' })).statusCode).toBe(200)
      const first = (await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-1', contentLength: 10 })).json() as UploadBody
      const again = (await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-1', contentLength: 10 })).json() as UploadBody
      expect(new URL(first.uploadUrl).pathname).toBe(new URL(again.uploadUrl).pathname)
      expect(backups.rows.get(hex(me.backupId))?.media.size).toBe(1)
      expect((await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-2', contentLength: BACKUP_MEDIA_MAX_BYTES + 1 })).statusCode).toBe(413)
      expect((await signed('POST', MEDIA_UPLOAD, { mediaId: 'a/b', contentLength: 10 })).statusCode).toBe(400)

      expect((await signed('GET', '/v1/backups/media/att-2/download-url')).statusCode).toBe(404)
      const download = await signed('GET', '/v1/backups/media/att-1/download-url')
      expect(download.statusCode).toBe(200)
      expect(download.headers['cache-control']).toBe('no-store')
    })

    it('answers 403 NOT_ENTITLED when the subscription provider denies the tier, and keeps the old tier', async () => {
      const asked: Array<[BackupTier, string | undefined]> = []
      const denying: SubscriptionProvider = {
        async entitlement(_id, requested, receipt): Promise<Entitlement> {
          asked.push([requested, receipt])
          return { kind: 'denied' }
        },
      }
      app = harness({ subscriptions: denying })
      await register()
      const res = await signed('PUT', TIER, { tier: 'paid', receipt: 'store-receipt' })
      expect(res.statusCode).toBe(403)
      expect((res.json() as ErrorBody).error.code).toBe('NOT_ENTITLED')
      expect(asked).toEqual([['paid', 'store-receipt']])
      expect(backups.rows.get(hex(me.backupId))?.tier).toBe('free')
    })

    it('serves info with no-store, and an archive download URL once an archive URL was issued', async () => {
      app = harness()
      await register()
      const before = await signed('GET', INFO)
      expect(before.statusCode).toBe(200)
      expect(before.headers['cache-control']).toBe('no-store')
      expect(before.json()).toMatchObject({ tier: 'free', mediaCount: 0, mediaBytes: 0 })
      expect(before.json()).not.toHaveProperty('archiveDownloadUrl')
      await signed('POST', UPLOAD, { contentLength: 42 })
      const after = await signed('GET', INFO)
      expect(after.json()).toMatchObject({ archiveBytes: 42 })
      const url = new URL((after.json() as { archiveDownloadUrl: string }).archiveDownloadUrl)
      expect(Number(url.searchParams.get('expires'))).toBe(Math.floor(clock.now() / 1000) + BACKUP_DOWNLOAD_URL_TTL_SECONDS)
    })

    it('answers 503 when no object store is configured, recording nothing', async () => {
      app = harness({ objects: new UnconfiguredObjectStore() })
      await register()
      const res = await signed('POST', UPLOAD, { contentLength: 1 })
      expect(res.statusCode).toBe(503)
      expect(backups.calls).toEqual(['touch'])
    })
  })
})

describe('backup routes: wiring in buildApp (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('registers every backup route on the root app, outside device auth, signature-gated', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    const routes = [
      ['POST', UPLOAD],
      ['POST', MEDIA_UPLOAD],
      ['GET', '/v1/backups/media/x/download-url'],
      ['GET', INFO],
      ['PUT', TIER],
      ['DELETE', BACKUPS],
    ] as const
    for (const [method, url] of routes) {
      const res = await app.inject({ method, url })
      expect(res.statusCode, `${method} ${url}`).toBe(401)
      expect((res.json() as ErrorBody).error.code).toBe('UNAUTHORIZED')
    }
    expect((await app.inject({ method: 'PUT', url: AUTH, payload: {} })).statusCode).toBe(400)
  })

  it('spends the per-IP budget on backup routes: 429 past RATE_LIMIT_PER_MIN', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '2' }), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    expect((await app.inject({ method: 'GET', url: INFO })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: INFO })).statusCode).toBe(401)
    const limited = await app.inject({ method: 'GET', url: INFO })
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_backup_routes'
  let pool: Pool
  let objects: InMemoryObjectStore
  let clock: ReturnType<typeof fakeClock>
  let me: BackupIdentity

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE backups, backup_media, backup_deletions CASCADE')
    // Real time: the DB clock judges expiry, the injected clock only the signature window.
    clock = fakeClock(Date.now())
    objects = new InMemoryObjectStore()
    me = newBackupIdentity()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool, now: clock.now }, objectStore: objects })
    const res = await app.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': me.idHeader }, payload: { publicKey: me.publicKeyBase64 } })
    expect(res.statusCode).toBe(204)
  })

  function signed(method: SignedRequest['method'], url: string, body?: unknown, options: SignOptions = {}, at = clock.now()) {
    const request = signedRequest(me, method, url, at, body, options)
    if (app === undefined) throw new Error('app not built')
    return app.inject({ method: request.method, url: request.url, headers: request.headers, ...(request.payload === undefined ? {} : { payload: request.payload }) })
  }

  async function generation(): Promise<string> {
    const { rows } = await pool.query<{ generation: string }>('SELECT generation FROM backups WHERE backup_id = $1', [me.backupId])
    return rows[0]?.generation ?? ''
  }

  it('AC1: a libsignal-signed request is accepted; another key, another body or a 6-minute-old timestamp is 401', async () => {
    expect((await signed('POST', UPLOAD, { contentLength: 1 })).statusCode).toBe(200)
    expect((await signed('POST', UPLOAD, { contentLength: 1 }, { signWith: PrivateKey.generate() })).statusCode).toBe(401)
    expect((await signed('POST', UPLOAD, { contentLength: 2 }, { signedBody: JSON.stringify({ contentLength: 1 }) })).statusCode).toBe(401)
    expect((await signed('POST', UPLOAD, { contentLength: 1 }, {}, clock.now() - SIX_MINUTES)).statusCode).toBe(401)
    const { rows } = await pool.query<{ archive_bytes: string }>('SELECT archive_bytes FROM backups WHERE backup_id = $1', [me.backupId])
    expect(rows).toEqual([{ archive_bytes: '1' }])
  })

  it('AC2: on the free tier an upload URL for 100 MiB + 1 byte is 413 and archive_bytes stays unset', async () => {
    const res = await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })
    expect(res.statusCode).toBe(413)
    const { rows } = await pool.query<{ archive_bytes: string | null, tier: string }>('SELECT archive_bytes, tier FROM backups WHERE backup_id = $1', [me.backupId])
    expect(rows).toEqual([{ archive_bytes: null, tier: 'free' }])
    expect((await signed('PUT', TIER, { tier: 'paid' })).statusCode).toBe(200)
    expect((await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })).statusCode).toBe(200)
  })

  it('AC3: after DELETE /v1/backups, GET /v1/backups/info is 404 and the archive and media objects are gone', async () => {
    expect((await signed('PUT', TIER, { tier: 'paid' })).statusCode).toBe(200)
    const archive = (await signed('POST', UPLOAD, { contentLength: 7 })).json() as UploadBody
    expect(objects.putViaUploadUrl(archive.uploadUrl, Buffer.from('archive'))).toBe('stored')
    for (const mediaId of ['m-1', 'm-2']) {
      const media = (await signed('POST', MEDIA_UPLOAD, { mediaId, contentLength: 5 })).json() as UploadBody
      expect(objects.putViaUploadUrl(media.uploadUrl, Buffer.from('media'))).toBe('stored')
    }
    const gen = await generation()
    expect(objects.keys()).toEqual([backupMediaObjectKey(gen, 'm-1'), backupMediaObjectKey(gen, 'm-2'), backupArchiveObjectKey(gen)].sort())
    const info = await signed('GET', INFO)
    expect(info.json()).toMatchObject({ tier: 'paid', archiveBytes: 7, mediaCount: 2, mediaBytes: 10 })

    expect((await signed('DELETE', BACKUPS)).statusCode).toBe(204)

    const after = await signed('GET', INFO)
    expect(after.statusCode).toBe(404)
    expect((after.json() as ErrorBody).error.code).toBe('NOT_FOUND')
    expect(objects.keys()).toEqual([])
    const { rows } = await pool.query<{ b: number, m: number }>(
      'SELECT (SELECT count(*)::int FROM backups) AS b, (SELECT count(*)::int FROM backup_media) AS m',
    )
    expect(rows).toEqual([{ b: 0, m: 0 }])
  })

  it('a deleted backupId may be registered again, under a fresh generation and possibly another key', async () => {
    const before = await generation()
    expect((await signed('DELETE', BACKUPS)).statusCode).toBe(204)
    const next = newBackupIdentity()
    const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': me.idHeader }, payload: { publicKey: next.publicKeyBase64 } })
    expect(res?.statusCode).toBe(204)
    const after = await generation()
    expect(after).not.toBe('')
    expect(after).not.toBe(before)
  })

  it('a 409 for a different key on a live backup leaves the registered key in place', async () => {
    const other = newBackupIdentity()
    const res = await app?.inject({ method: 'PUT', url: AUTH, headers: { 'x-backup-id': me.idHeader }, payload: { publicKey: other.publicKeyBase64 } })
    expect(res?.statusCode).toBe(409)
    expect((await signed('GET', INFO)).statusCode).toBe(200)
  })
})
