import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore } from '../accounts/account-store.js'
import type { DeviceCheck } from '../accounts/account-store.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { runMigrations } from '../db/migrate.js'
import { ATTACHMENT_MAX_BYTES, InMemoryObjectStore, UnconfiguredObjectStore } from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { attachmentObjectKey } from './attachment-store.js'
import type { IssueAttachmentResult } from './attachment-store.js'
import {
  ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS,
  ATTACHMENT_UPLOADS_PER_HOUR,
  ATTACHMENT_UPLOAD_URL_TTL_SECONDS,
  UPLOAD_RATE_WINDOW_MS,
  registerAttachmentRoutes,
} from './routes.js'

const DB_SUITE = 'attachment routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const UPLOAD_URL = '/v1/attachments/upload-url'
const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const OTHER_ACI = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'
const ATTACHMENT_ID = '3d1c9a7e-5b2f-4c8d-9e0a-1f2b3c4d5e6f'
const MIB = 1_048_576
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface UploadBody {
  attachmentId: string
  uploadUrl: string
  uploadHeaders: Record<string, string>
}

function basic(aci: string, password: string): string {
  return `Basic ${Buffer.from(`${aci}.1:${password}`).toString('base64')}`
}

function downloadUrl(id: string): string {
  return `/v1/attachments/${id}/download-url`
}

/** A clock the test moves by hand. */
function fakeClock(start = Date.UTC(2026, 9, 9, 1, 0, 0)): { now: () => number, advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('attachment routes: wiring and validation (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('registers both routes behind device auth when accounts deps are given', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    const routes: Array<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
      { method: 'POST', url: UPLOAD_URL, payload: { contentLength: 1 } },
      { method: 'GET', url: downloadUrl(ATTACHMENT_ID) },
    ]
    for (const route of routes) expect((await app.inject(route)).statusCode, `${route.method} ${route.url}`).toBe(401)
  })

  /** Accepts device 1 of ACI and OTHER_ACI with PASSWORD. */
  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return (aci === ACI || aci === OTHER_ACI) && deviceId === 1 && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }

  interface StubOptions {
    readonly objects?: ObjectStore
    readonly issue?: IssueAttachmentResult
    /** Ids exists() answers true for. */
    readonly known?: readonly string[]
    readonly now?: () => number
  }

  /** The routes over a stub attachment store, with buildApp's strict ajv; records every issue and exists call. */
  function harness(stub: StubOptions = {}) {
    const issued: Array<{ aci: string, id: string, size: number }> = []
    const looked: string[] = []
    const built = Fastify({
      logger: false,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerAttachmentRoutes(scope, {
        attachments: {
          issue: async (aci: string, id: string, size: number): Promise<IssueAttachmentResult> => {
            issued.push({ aci, id, size })
            return stub.issue ?? { kind: 'issued' }
          },
          exists: async (id: string) => {
            looked.push(id)
            return (stub.known ?? []).includes(id)
          },
        },
        objects: stub.objects ?? new InMemoryObjectStore(),
        ...(stub.now === undefined ? {} : { now: stub.now }),
      })
    })
    return { app: built, issued, looked }
  }

  const authorization = basic(ACI, PASSWORD)

  it('POST upload-url mints a fresh attachment id, records it with its size, and returns a 1-hour PUT URL for attachments/<id>', async () => {
    const objects = new InMemoryObjectStore()
    const h = harness({ objects })
    app = h.app
    const post = () => app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 2 * MIB }, headers: { authorization } })
    const first = await post()
    const second = await post()
    expect(first?.statusCode).toBe(200)
    const a = first?.json() as UploadBody
    const b = second?.json() as UploadBody
    expect(a.attachmentId).toMatch(UUID_RE)
    expect(b.attachmentId).not.toBe(a.attachmentId)
    expect(a.uploadHeaders).toEqual({ 'content-length': String(2 * MIB) })
    expect(h.issued).toEqual([
      { aci: ACI, id: a.attachmentId, size: 2 * MIB },
      { aci: ACI, id: b.attachmentId, size: 2 * MIB },
    ])
    const expires = Number(new URL(a.uploadUrl).searchParams.get('expires'))
    expect(expires - Math.floor(Date.now() / 1000)).toBeGreaterThan(ATTACHMENT_UPLOAD_URL_TTL_SECONDS - 30)
    expect(expires - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(ATTACHMENT_UPLOAD_URL_TTL_SECONDS)
    expect(objects.putViaUploadUrl(a.uploadUrl, Buffer.alloc(2 * MIB))).toBe('stored')
    expect(objects.keys()).toEqual([attachmentObjectKey(a.attachmentId)])
  })

  it.each([
    ['100 MiB + 1 byte', { contentLength: ATTACHMENT_MAX_BYTES + 1 }],
    ['zero bytes', { contentLength: 0 }],
    ['a fractional length', { contentLength: 1.5 }],
    ['a string length', { contentLength: '100' }],
    ['no length', {}],
    ['a client-chosen id', { contentLength: 10, attachmentId: ATTACHMENT_ID }],
    ['a filename', { contentLength: 10, fileName: 'photo.jpg' }],
  ])('rejects POST upload-url with %s as 400, spending nothing', async (_what, payload) => {
    const h = harness()
    app = h.app
    expect((await app.inject({ method: 'POST', url: UPLOAD_URL, payload, headers: { authorization } })).statusCode).toBe(400)
    expect(h.issued).toEqual([])
  })

  it('accepts exactly 100 MiB', async () => {
    app = harness().app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: ATTACHMENT_MAX_BYTES }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect((res.json() as UploadBody).uploadHeaders).toEqual({ 'content-length': String(ATTACHMENT_MAX_BYTES) })
  })

  it('rejects a query string on either route, and a malformed attachment id, as 400', async () => {
    const h = harness()
    app = h.app
    expect((await app.inject({ method: 'POST', url: `${UPLOAD_URL}?x=1`, payload: { contentLength: 1 }, headers: { authorization } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${downloadUrl(ATTACHMENT_ID)}?x=1`, headers: { authorization } })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: downloadUrl('not-an-id'), headers: { authorization } })).statusCode).toBe(400)
    expect(h.looked).toEqual([])
  })

  it('answers both routes with 503 UNAVAILABLE when no object store is configured, recording no attachment', async () => {
    const h = harness({ objects: new UnconfiguredObjectStore(), known: [ATTACHMENT_ID] })
    app = h.app
    const post = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(post.statusCode).toBe(503)
    expect((post.json() as ErrorBody).error.code).toBe('UNAVAILABLE')
    expect(h.issued).toEqual([])
    const get = await app.inject({ method: 'GET', url: downloadUrl(ATTACHMENT_ID), headers: { authorization } })
    expect(get.statusCode).toBe(503)
  })

  it('POST upload-url for an account that is gone is 404', async () => {
    app = harness({ issue: { kind: 'not-found' } }).app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(404)
    expect((res.json() as ErrorBody).error.code).toBe('NOT_FOUND')
  })

  it('GET download-url is 404 NOT_FOUND for an unknown (or expired) id, and a no-store 10-minute GET URL otherwise', async () => {
    const objects = new InMemoryObjectStore()
    const h = harness({ objects, known: [ATTACHMENT_ID] })
    app = h.app
    const missing = await app.inject({ method: 'GET', url: downloadUrl(OTHER_ACI), headers: { authorization } })
    expect(missing.statusCode).toBe(404)
    expect((missing.json() as ErrorBody).error).toMatchObject({ code: 'NOT_FOUND', message: 'no such attachment' })

    // The id is matched case-insensitively.
    const res = await app.inject({ method: 'GET', url: downloadUrl(ATTACHMENT_ID.toUpperCase()), headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const url = new URL((res.json() as { downloadUrl: string }).downloadUrl)
    expect(decodeURIComponent(url.pathname.slice(1))).toBe(attachmentObjectKey(ATTACHMENT_ID))
    expect(url.searchParams.get('op')).toBe('get')
    const expires = Number(url.searchParams.get('expires'))
    expect(expires - Math.floor(Date.now() / 1000)).toBeGreaterThan(ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS - 30)
    expect(expires - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS)
    expect(h.looked).toEqual([OTHER_ACI, ATTACHMENT_ID])
  })

  it('AC3: the 101st upload-url request inside an hour from one account is 429; another account is unaffected; the hour then frees a slot', async () => {
    const clock = fakeClock()
    const h = harness({ now: clock.now })
    app = h.app
    const post = (aci = ACI) => app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 1 }, headers: { authorization: basic(aci, PASSWORD) } })
    for (let i = 0; i < ATTACHMENT_UPLOADS_PER_HOUR; i += 1) {
      expect((await post())?.statusCode, `request ${i + 1}`).toBe(200)
      clock.advance(30_000)
    }
    const refused = await post()
    expect(refused?.statusCode).toBe(429)
    const body = refused?.json() as ErrorBody & { retryAfter: number }
    expect(body.error.code).toBe('RATE_LIMITED')
    // 100 requests 30 s apart: the first ages out 10 minutes from now.
    expect(body.retryAfter).toBe(600)
    expect(refused?.headers['retry-after']).toBe('600')
    expect(h.issued).toHaveLength(ATTACHMENT_UPLOADS_PER_HOUR)
    expect((await post(OTHER_ACI))?.statusCode).toBe(200)
    clock.advance(UPLOAD_RATE_WINDOW_MS - ATTACHMENT_UPLOADS_PER_HOUR * 30_000)
    expect((await post())?.statusCode).toBe(200)
  })

  it('caps declared upload bytes at 1 GiB per account per UTC day; an over-budget request spends nothing', async () => {
    const clock = fakeClock()
    const h = harness({ now: clock.now })
    app = h.app
    const post = (contentLength: number, aci = ACI) =>
      app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength }, headers: { authorization: basic(aci, PASSWORD) } })
    for (let i = 0; i < 10; i += 1) expect((await post(ATTACHMENT_MAX_BYTES))?.statusCode, `100 MiB #${i + 1}`).toBe(200)
    const refused = await post(ATTACHMENT_MAX_BYTES)
    expect(refused?.statusCode).toBe(429)
    // The fake clock sits at 01:00 UTC: the budget frees at the next midnight, 23 h away.
    expect((refused?.json() as { retryAfter: number }).retryAfter).toBe(23 * 3600)
    // 1000 MiB spent; 24 MiB is exactly what is left.
    expect((await post(24 * MIB))?.statusCode).toBe(200)
    expect((await post(1))?.statusCode).toBe(429)
    expect((await post(ATTACHMENT_MAX_BYTES, OTHER_ACI))?.statusCode).toBe(200)
    expect(h.issued).toHaveLength(12)
    clock.advance(23 * 3600 * 1000)
    expect((await post(ATTACHMENT_MAX_BYTES))?.statusCode).toBe(200)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_attachment_routes'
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

  it('upload-url -> PUT -> download-url from another account\'s device serves the same ciphertext; the row holds id, size and uploader only', async () => {
    const sender = await account('+15550520001')
    const recipient = await account('+15550520002')
    const ciphertext = Buffer.from('already-encrypted-attachment-bytes')
    const res = await app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: ciphertext.length }, headers: { authorization: basic(sender, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const upload = res?.json() as UploadBody
    expect(upload.attachmentId).toMatch(UUID_RE)
    expect(objects.putViaUploadUrl(upload.uploadUrl, ciphertext)).toBe('stored')

    const { rows } = await pool.query<{ id: string, size: number, uploader_aci: string }>('SELECT id, size, uploader_aci FROM attachments')
    expect(rows).toEqual([{ id: upload.attachmentId, size: ciphertext.length, uploader_aci: sender }])

    const get = await app?.inject({ method: 'GET', url: downloadUrl(upload.attachmentId), headers: { authorization: basic(recipient, PASSWORD) } })
    expect(get?.statusCode).toBe(200)
    expect(get?.headers['cache-control']).toBe('no-store')
    expect(objects.getViaUrl((get?.json() as { downloadUrl: string }).downloadUrl)?.equals(ciphertext)).toBe(true)
  })

  it('download-url for an id never issued is 404', async () => {
    const aci = await account('+15550520003')
    const res = await app?.inject({ method: 'GET', url: downloadUrl(ATTACHMENT_ID), headers: { authorization: basic(aci, PASSWORD) } })
    expect(res?.statusCode).toBe(404)
  })

  it('with no object store configured, upload-url is 503 and writes no row', async () => {
    await app?.close()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: new UnconfiguredObjectStore() })
    const aci = await account('+15550520004')
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization: basic(aci, PASSWORD) } })
    expect(res.statusCode).toBe(503)
    const { rows } = await pool.query('SELECT 1 FROM attachments')
    expect(rows).toEqual([])
  })

  it('AC3 through the production wiring: 100 upload-url requests in an hour succeed, the 101st is 429', async () => {
    await app?.close()
    const clock = fakeClock()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool, now: clock.now }, objectStore: objects })
    const aci = await account('+15550520005')
    const post = () => app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 1 }, headers: { authorization: basic(aci, PASSWORD) } })
    // 30 s apart, so the scope-wide 60/min per-account and per-IP buckets never refuse first.
    for (let i = 0; i < ATTACHMENT_UPLOADS_PER_HOUR; i += 1) {
      expect((await post())?.statusCode, `request ${i + 1}`).toBe(200)
      clock.advance(30_000)
    }
    const refused = await post()
    expect(refused?.statusCode).toBe(429)
    expect((refused?.json() as { retryAfter: number }).retryAfter).toBeGreaterThan(0)
    const { rows } = await pool.query<{ n: number }>('SELECT count(*)::int AS n FROM attachments')
    expect(rows[0]?.n).toBe(ATTACHMENT_UPLOADS_PER_HOUR)
  })
})
