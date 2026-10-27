// MSGR-1.12-SERVER: every fact contracts/msgr-1-12-server.yaml publishes, carried through the REAL backup
// routes (src/backups/routes.ts schemas, the signature check in src/backups/signature.ts and the response
// serializer) with libsignal-signed requests, plus the runtime facts the mock checker cannot see: the one
// fixed 401 vs the 404 for a fresh unknown backup, the 300000 ms window edge, the tier-measured caps, paid-only
// media, the exact tier spellings, omission-not-null on info, and the empty 204s. The lane-side pins (receipts,
// hashes, parsed specs) live in src/backups/backup-contract.test.ts; the database path stays with
// src/backups/routes.test.ts.
import { randomUUID } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import Fastify from 'fastify'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  BACKUP_ARCHIVE_MAX_BYTES,
  BACKUP_FREE_ARCHIVE_MAX_BYTES,
  BACKUP_MEDIA_MAX_BYTES,
  InMemoryObjectStore,
} from '../profiles/object-store.js'
import { newBackupIdentity, signedRequest } from '../testing/backup-signing.js'
import type { BackupIdentity, SignOptions, SignedRequest } from '../testing/backup-signing.js'
import type { BackupInfo, BackupRecord, BackupTier, RegisterBackupResult } from './backup-store.js'
import {
  BACKUP_AUTH_REQUEST_FIELDS,
  BACKUP_INFO_RESPONSE_FIELDS,
  BACKUP_INFO_RESPONSE_REQUIRED,
  BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS,
  BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS,
  BACKUP_SIGNED_HEADER_FIELDS,
  BACKUP_TIER_VALUES,
  BACKUP_UPLOAD_HEADERS_REQUIRED,
  BACKUP_UPLOAD_URL_RESPONSE_FIELDS,
  registerBackupRoutes,
} from './routes.js'
import type { BackupRouteDeps } from './routes.js'
import { BACKUP_ID_HEADER, BACKUP_SIGNATURE_HEADER, BACKUP_TIMESTAMP_HEADER, BACKUP_TIMESTAMP_SKEW_MS } from './signature.js'
import { StubSubscriptionProvider } from './subscriptions.js'
import type { SubscriptionProvider } from './subscriptions.js'

const AUTH_V1 = 'msgr-server-backups-auth-v1'
const UPLOAD_URL_V1 = 'msgr-server-backups-upload-url-v1'
const UPLOAD_URL_RESPONSE_V1 = 'msgr-server-backups-upload-url-response-v1'
const MEDIA_UPLOAD_URL_V1 = 'msgr-server-backups-media-upload-url-v1'
const MEDIA_DOWNLOAD_URL_RESPONSE_V1 = 'msgr-server-backups-media-download-url-response-v1'
const INFO_RESPONSE_V1 = 'msgr-server-backups-info-response-v1'
const TIER_V1 = 'msgr-server-backups-tier-v1'
const DELETE_V1 = 'msgr-server-backups-delete-v1'

type BackupsPort = BackupRouteDeps['backups']

/** BackupStore's contract over Maps (the DB-backed store is pinned by routes.test.ts / backup-store.test.ts). */
class FakeBackups implements BackupsPort {
  readonly rows = new Map<string, { publicKey: Buffer, generation: string, tier: BackupTier, archiveBytes?: number, archiveUpdatedAt?: Date, media: Map<string, number> }>()

  async register(backupId: Buffer, publicKey: Buffer): Promise<RegisterBackupResult> {
    const row = this.rows.get(backupId.toString('hex'))
    if (row !== undefined) return row.publicKey.equals(publicKey) ? 'registered' : 'conflict'
    this.rows.set(backupId.toString('hex'), { publicKey, generation: randomUUID(), tier: 'free', media: new Map() })
    return 'registered'
  }

  async lookup(backupId: Buffer): Promise<BackupRecord | undefined> {
    const row = this.rows.get(backupId.toString('hex'))
    if (row === undefined) return undefined
    const at = new Date(Date.UTC(2026, 9, 12))
    return { backupId, publicKey: row.publicKey, generation: row.generation, tier: row.tier, archiveBytes: row.archiveBytes, archiveUpdatedAt: row.archiveUpdatedAt, createdAt: at, lastUsedAt: at }
  }

  async touch(): Promise<void> {}

  async setArchive(backupId: Buffer, bytes: number): Promise<boolean> {
    const row = this.rows.get(backupId.toString('hex'))
    if (row === undefined) return false
    row.archiveBytes = bytes
    row.archiveUpdatedAt = new Date(Date.UTC(2026, 9, 12, 9))
    return true
  }

  async setTier(backupId: Buffer, tier: BackupTier): Promise<boolean> {
    const row = this.rows.get(backupId.toString('hex'))
    if (row === undefined) return false
    row.tier = tier
    return true
  }

  async issueMedia(backupId: Buffer, mediaId: string, size: number): Promise<boolean> {
    const row = this.rows.get(backupId.toString('hex'))
    if (row === undefined) return false
    row.media.set(mediaId, size)
    return true
  }

  async mediaExists(backupId: Buffer, mediaId: string): Promise<boolean> {
    return this.rows.get(backupId.toString('hex'))?.media.has(mediaId) ?? false
  }

  async info(backupId: Buffer): Promise<BackupInfo | undefined> {
    const record = await this.lookup(backupId)
    const row = this.rows.get(backupId.toString('hex'))
    if (record === undefined || row === undefined) return undefined
    return { ...record, mediaCount: row.media.size, mediaBytes: [...row.media.values()].reduce((a, b) => a + b, 0) }
  }

  async deleteBackup(backupId: Buffer): Promise<string[] | undefined> {
    return this.rows.delete(backupId.toString('hex')) ? [] : undefined
  }
}

describe('server backup contracts through the production schemas, signature check and serializer', () => {
  const AUTH = '/v1/backups/auth'
  const UPLOAD = '/v1/backups/upload-url'
  const MEDIA_UPLOAD = '/v1/backups/media/upload-url'
  const mediaDownload = (id: string): string => `/v1/backups/media/${id}/download-url`
  const INFO = '/v1/backups/info'
  const TIER = '/v1/backups/tier'
  const BACKUPS = '/v1/backups'
  const T0 = Date.UTC(2026, 9, 12, 9, 0, 0)
  let app: FastifyInstance | undefined
  let backups: FakeBackups
  let me: BackupIdentity

  /** The production routes with buildApp's strict ajv and error envelope. */
  function harness(subscriptions: SubscriptionProvider = new StubSubscriptionProvider()): FastifyInstance {
    const built = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation !== undefined ? 400 : (error.statusCode ?? 500)
      const code = status === 400 ? (error.validation === undefined ? (error.code ?? 'BAD_REQUEST') : 'VALIDATION_FAILED') : 'INTERNAL'
      return reply.status(status).send({ error: { code, message: error.message, requestId: request.id } })
    })
    registerBackupRoutes(built, { backups, objects: new InMemoryObjectStore({ now: () => T0 }), subscriptions, now: () => T0 })
    return built
  }

  beforeEach(() => {
    backups = new FakeBackups()
    me = newBackupIdentity()
    app = harness()
  })
  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  function inject(request: { method: SignedRequest['method'], url: string, headers?: Record<string, string>, payload?: string | Record<string, unknown> }) {
    if (app === undefined) throw new Error('app not built')
    return app.inject({ method: request.method, url: request.url, headers: request.headers ?? {}, ...(request.payload === undefined ? {} : { payload: request.payload }) })
  }
  const signed = (method: SignedRequest['method'], url: string, body?: unknown, options: SignOptions = {}, at = T0, who = me) =>
    inject(signedRequest(who, method, url, at, body, options))
  const register = (identity: BackupIdentity, publicKey = identity.publicKeyBase64) =>
    inject({ method: 'PUT', url: AUTH, headers: { [BACKUP_ID_HEADER]: identity.idHeader }, payload: { publicKey } })
  const code = (res: { json: () => unknown }): string => (res.json() as { error: { code: string } }).error.code

  it(`${AUTH_V1}: {publicKey} registers (204, empty body), the same key again is 204, another key 409 BACKUP_EXISTS`, async () => {
    expect(BACKUP_AUTH_REQUEST_FIELDS).toEqual(['publicKey'])
    const first = await register(me)
    expect(first.statusCode).toBe(204)
    expect(first.body).toBe('')
    expect((await register(me)).statusCode).toBe(204)
    const other = await register(me, newBackupIdentity().publicKeyBase64)
    expect(other.statusCode).toBe(409)
    expect(code(other)).toBe('BACKUP_EXISTS')
  })

  it(`${AUTH_V1}: malformed id, a non-33-byte, null, renamed or extra-key publicKey body is a 400`, async () => {
    const bad = (headers: Record<string, string>, payload: Record<string, unknown>) => inject({ method: 'PUT', url: AUTH, headers, payload })
    const id = { [BACKUP_ID_HEADER]: me.idHeader }
    expect((await bad({ [BACKUP_ID_HEADER]: 'not base64!' }, { publicKey: me.publicKeyBase64 })).statusCode).toBe(400)
    expect((await bad({ [BACKUP_ID_HEADER]: Buffer.alloc(8).toString('base64') }, { publicKey: me.publicKeyBase64 })).statusCode).toBe(400)
    expect((await bad(id, { publicKey: Buffer.alloc(32, 5).toString('base64') })).statusCode).toBe(400)
    expect((await bad(id, { publicKey: 33 })).statusCode).toBe(400)
    expect((await bad(id, { publicKey: null })).statusCode).toBe(400)
    expect((await bad(id, { public_key: me.publicKeyBase64 })).statusCode).toBe(400)
    expect((await bad(id, { publicKey: me.publicKeyBase64, extra: 1 })).statusCode).toBe(400)
    expect(backups.rows.size).toBe(0)
  })

  it(`${AUTH_V1}: two concurrent registrations of one id under different keys yield one 204 and one 409`, async () => {
    const thief = newBackupIdentity()
    const results = await Promise.all([register(me), register(me, thief.publicKeyBase64)])
    expect(results.map((r) => r.statusCode).sort()).toEqual([204, 409])
    expect(backups.rows.size).toBe(1)
  })

  it(`${DELETE_V1}: the signed headers authenticate; any signature failure is the one fixed 401, a fresh unknown id 404`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    const good = signedRequest(me, 'GET', INFO, T0)
    const without = (name: string) => Object.fromEntries(Object.entries(good.headers).filter(([key]) => key !== name))
    const failures: Array<Promise<{ statusCode: number, json: () => unknown }>> = [
      ...BACKUP_SIGNED_HEADER_FIELDS.map((h) => inject({ method: 'GET', url: INFO, headers: without(h) })),
      inject({ method: 'GET', url: INFO, headers: { ...good.headers, [BACKUP_SIGNATURE_HEADER]: Buffer.alloc(64).toString('base64') } }),
      inject({ method: 'GET', url: INFO, headers: { ...good.headers, [BACKUP_TIMESTAMP_HEADER]: '12e5' } }),
      signed('GET', INFO, undefined, { signWith: PrivateKey.generate() }),
      signed('GET', INFO, undefined, { signedPath: `${INFO}x` }),
      signed('POST', UPLOAD, { contentLength: 2 }, { signedBody: JSON.stringify({ contentLength: 1 }) }),
      signed('GET', INFO, undefined, {}, T0 - BACKUP_TIMESTAMP_SKEW_MS - 1),
      signed('GET', INFO, undefined, {}, T0 + BACKUP_TIMESTAMP_SKEW_MS + 1),
      signed('DELETE', BACKUPS, undefined, { signWith: PrivateKey.generate() }),
    ]
    const bodies = new Set<string>()
    for (const res of await Promise.all(failures)) {
      expect(res.statusCode).toBe(401)
      const { error } = res.json() as { error: { code: string, message: string } }
      bodies.add(`${error.code}|${error.message}`)
    }
    expect([...bodies]).toEqual(['UNAUTHORIZED|invalid credentials'])
    // The window edge itself is inside.
    expect((await signed('GET', INFO, undefined, {}, T0 - BACKUP_TIMESTAMP_SKEW_MS)).statusCode).toBe(200)
    const stranger = await signed('GET', INFO, undefined, {}, T0, newBackupIdentity())
    expect(stranger.statusCode).toBe(404)
    expect(code(stranger)).toBe('NOT_FOUND')
    expect(backups.rows.size).toBe(1)
  })

  it(`${DELETE_V1}: a signed DELETE is 204 with an empty body, then the backup reads as gone (404)`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    const res = await signed('DELETE', BACKUPS)
    expect(res.statusCode).toBe(204)
    expect(res.body).toBe('')
    expect((await signed('GET', INFO)).statusCode).toBe(404)
    expect((await signed('DELETE', BACKUPS)).statusCode).toBe(404)
  })

  it(`${UPLOAD_URL_V1} / ${UPLOAD_URL_RESPONSE_V1}: 200 is exactly {uploadUrl, uploadHeaders{content-length}}; the cap is the tier's`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    const ok = await signed('POST', UPLOAD, { contentLength: 42 })
    expect(ok.statusCode).toBe(200)
    const body = ok.json() as Record<string, unknown>
    expect(Object.keys(body)).toEqual([...BACKUP_UPLOAD_URL_RESPONSE_FIELDS])
    expect(typeof body['uploadUrl']).toBe('string')
    expect(body['uploadHeaders']).toEqual({ [BACKUP_UPLOAD_HEADERS_REQUIRED[0]]: '42' })
    expect(ok.body).not.toContain('Content-Length')
    for (const payload of [{}, { contentLength: null }, { content_length: 1 }, { contentLength: 0 }, { contentLength: '1' }, { contentLength: 1, extra: 1 }]) {
      expect((await signed('POST', UPLOAD, payload)).statusCode, JSON.stringify(payload)).toBe(400)
    }
    // The cap is measured against the tier, not the element's presence: the same length flips 413 -> 200 on paid.
    const over = await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })
    expect(over.statusCode).toBe(413)
    expect(code(over)).toBe('PAYLOAD_TOO_LARGE')
    expect((await signed('PUT', TIER, { tier: 'paid' })).statusCode).toBe(200)
    expect((await signed('POST', UPLOAD, { contentLength: BACKUP_FREE_ARCHIVE_MAX_BYTES + 1 })).statusCode).toBe(200)
    expect((await signed('POST', UPLOAD, { contentLength: BACKUP_ARCHIVE_MAX_BYTES + 1 })).statusCode).toBe(413)
  })

  it(`${MEDIA_UPLOAD_URL_V1} / ${MEDIA_DOWNLOAD_URL_RESPONSE_V1}: paid only, capped, pattern-checked; download is exactly {downloadUrl}, no-store`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    const free = await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-1', contentLength: 10 })
    expect(free.statusCode).toBe(403)
    expect(code(free)).toBe('PAID_TIER_REQUIRED')
    expect((await signed('PUT', TIER, { tier: 'paid' })).statusCode).toBe(200)
    const ok = await signed('POST', MEDIA_UPLOAD, Object.fromEntries(BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS.map((f) => [f, f === 'mediaId' ? 'att-1' : 10])))
    expect(ok.statusCode).toBe(200)
    expect(Object.keys(ok.json() as object)).toEqual([...BACKUP_UPLOAD_URL_RESPONSE_FIELDS])
    expect((ok.json() as { uploadHeaders: unknown }).uploadHeaders).toEqual({ 'content-length': '10' })
    expect((await signed('POST', MEDIA_UPLOAD, { mediaId: 'att-2', contentLength: BACKUP_MEDIA_MAX_BYTES + 1 })).statusCode).toBe(413)
    for (const payload of [{ mediaId: 'a/b', contentLength: 1 }, { mediaId: 'x'.repeat(65), contentLength: 1 }, { contentLength: 1 }, { mediaId: 'att-3' }]) {
      expect((await signed('POST', MEDIA_UPLOAD, payload)).statusCode, JSON.stringify(payload)).toBe(400)
    }

    const download = await signed('GET', mediaDownload('att-1'))
    expect(download.statusCode).toBe(200)
    expect(Object.keys(download.json() as object)).toEqual([...BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS])
    expect(typeof (download.json() as { downloadUrl: unknown }).downloadUrl).toBe('string')
    expect(download.headers['cache-control']).toBe('no-store')
    const unknown = await signed('GET', mediaDownload('att-9'))
    expect(unknown.statusCode).toBe(404)
    expect(code(unknown)).toBe('NOT_FOUND')
  })

  it(`${INFO_RESPONSE_V1}: the required keys are always present; the archive keys are OMITTED (never null) until an archive URL is issued`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    const optional = BACKUP_INFO_RESPONSE_FIELDS.filter((f) => !(BACKUP_INFO_RESPONSE_REQUIRED as readonly string[]).includes(f))
    expect(optional).toEqual(['archiveBytes', 'archiveUpdatedAt', 'archiveDownloadUrl'])
    const before = await signed('GET', INFO)
    expect(before.statusCode).toBe(200)
    expect(before.headers['cache-control']).toBe('no-store')
    const beforeBody = JSON.parse(before.body) as Record<string, unknown>
    expect(Object.keys(beforeBody).sort()).toEqual([...BACKUP_INFO_RESPONSE_REQUIRED].sort())
    for (const f of optional) expect(before.body, f).not.toContain(`"${f}"`)
    expect(Object.values(beforeBody)).not.toContain(null)
    expect(BACKUP_TIER_VALUES).toContain(beforeBody['tier'])

    expect((await signed('POST', UPLOAD, { contentLength: 7 })).statusCode).toBe(200)
    const after = JSON.parse((await signed('GET', INFO)).body) as Record<string, unknown>
    // Key order is not a wire fact (the serializer writes required keys first); the key SET is.
    expect(Object.keys(after).sort()).toEqual([...BACKUP_INFO_RESPONSE_FIELDS].sort())
    expect(Object.values(after)).not.toContain(null)
    expect(after).toMatchObject({ tier: 'free', archiveBytes: 7, mediaCount: 0, mediaBytes: 0 })
  })

  it(`${TIER_V1}: exact enum spellings, receipt optional and <= 8192, 200 exactly {tier}, a denied entitlement 403 NOT_ENTITLED`, async () => {
    expect((await register(me)).statusCode).toBe(204)
    for (const tier of BACKUP_TIER_VALUES) {
      const res = await signed('PUT', TIER, { tier })
      expect(res.statusCode, tier).toBe(200)
      expect(res.json(), tier).toEqual({ tier })
    }
    expect((await signed('PUT', TIER, { tier: 'paid', receipt: 'r'.repeat(8192) })).statusCode).toBe(200)
    for (const payload of [{ tier: 'premium' }, { tier: 'PAID' }, { tier: null }, {}, { tier: 'paid', receipt: 'r'.repeat(8193) }, { tier: 'paid', receipt: '' }, { tier: 'paid', extra: 1 }]) {
      const res = await signed('PUT', TIER, payload)
      expect(res.statusCode, JSON.stringify(payload)).toBe(400)
      expect(code(res), JSON.stringify(payload)).toBe('VALIDATION_FAILED')
    }
    await app?.close()
    app = harness({ async entitlement() { return { kind: 'denied' } } })
    expect((await register(me)).statusCode).toBe(204)
    const denied = await signed('PUT', TIER, { tier: 'paid', receipt: 'store-receipt' })
    expect(denied.statusCode).toBe(403)
    expect(code(denied)).toBe('NOT_ENTITLED')
  })

  it('a signed body that is not JSON is a 400, never a signature pass', async () => {
    expect((await register(me)).statusCode).toBe(204)
    const request = signedRequest(me, 'POST', UPLOAD, T0, { contentLength: 1 })
    const res = await inject({ ...request, payload: '{"contentLength":' })
    expect(res.statusCode).toBe(400)
  })
})
