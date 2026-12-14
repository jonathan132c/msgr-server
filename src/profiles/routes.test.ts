import { randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore, PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import type { DeviceCheck } from '../accounts/account-store.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { AVATAR_GET_URL_TTL_SECONDS, AVATAR_MAX_BYTES, InMemoryObjectStore, UnconfiguredObjectStore } from './object-store.js'
import type { ObjectStore } from './object-store.js'
import { AVATAR_UPLOAD_CLAIM_SECONDS } from './profile-store.js'
import type { IssueAvatarUploadResult, ProfileWrite, StoredProfile, UpsertProfileResult } from './profile-store.js'
import { PROFILE_CIPHERTEXT_MAX_BYTES, newAvatarKey, registerProfileRoutes } from './routes.js'

const DB_SUITE = 'profile routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PROFILE = '/v1/profile'
const UPLOAD_URL = '/v1/profile/avatar/upload-url'
const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const OTHER_ACI = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface UploadBody {
  avatarKey: string
  uploadUrl: string
  uploadHeaders: Record<string, string>
}

interface ProfileOut {
  nameCiphertext: string
  aboutCiphertext: string
  identityKey: string
  updatedAt: string
  avatarUrl?: string
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** Base64 of `bytes` bytes of ciphertext-looking noise (deterministic per seed). */
function ciphertext(bytes: number, seed = 1): string {
  return Buffer.from(Array.from({ length: bytes }, (_, i) => (i * 31 + seed) % 256)).toString('base64')
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('profile routes: wiring and validation (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('registers all three routes behind device auth when accounts deps are given', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, objectStore: new InMemoryObjectStore() })
    const routes: Array<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
      { method: 'PUT', url: PROFILE, payload: { nameCiphertext: 'AA==', aboutCiphertext: 'AA==' } },
      { method: 'GET', url: `${PROFILE}/${ACI}` },
      { method: 'POST', url: UPLOAD_URL, payload: { contentLength: 1 } },
    ]
    for (const route of routes) expect((await app.inject(route)).statusCode, `${route.method} ${route.url}`).toBe(401)
  })

  /** Accepts device 1 of ACI with PASSWORD. */
  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return aci === ACI && deviceId === PRIMARY_DEVICE_ID && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }

  interface StubOptions {
    readonly stored?: StoredProfile
    readonly upsert?: UpsertProfileResult
    readonly issue?: IssueAvatarUploadResult
    /** What each sweep returns, as expired keys. */
    readonly expired?: readonly string[]
    /** What each deferred re-delete sweep returns, as due keys. */
    readonly due?: readonly string[]
  }

  /** The routes over a stub profile store, with buildApp's strict ajv; records every write, issue and sweep. */
  function harness(objects: ObjectStore = new InMemoryObjectStore(), stub: StubOptions = {}) {
    const writes: Array<{ aci: string, write: ProfileWrite }> = []
    const issued: Array<{ aci: string, avatarKey: string }> = []
    let sweeps = 0
    let deletionSweeps = 0
    const built = Fastify({
      logger: false,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } },
    })
    // buildApp's envelope for schema failures, so a 400 serializes against the routes' errorSchema.
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerProfileRoutes(scope, {
        profiles: {
          upsertProfile: async (aci: string, write: ProfileWrite): Promise<UpsertProfileResult> => {
            writes.push({ aci, write })
            return stub.upsert ?? { kind: 'saved', previousAvatarKey: null }
          },
          getProfile: async () => stub.stored,
          issueAvatarUpload: async (aci: string, avatarKey: string): Promise<IssueAvatarUploadResult> => {
            issued.push({ aci, avatarKey })
            return stub.issue ?? { kind: 'issued' }
          },
          sweepExpiredAvatarUploads: async () => {
            sweeps += 1
            return [...(stub.expired ?? [])]
          },
          sweepDueAvatarDeletions: async () => {
            deletionSweeps += 1
            return [...(stub.due ?? [])]
          },
        },
        objects,
      })
    })
    return { app: built, writes, issued, sweeps: () => sweeps, deletionSweeps: () => deletionSweeps }
  }

  const authorization = basic(ACI, PRIMARY_DEVICE_ID, PASSWORD)

  it('AC4: a nameCiphertext of 4 KiB + 1 byte is 400 naming the field, and nothing is written', async () => {
    const h = harness()
    app = h.app
    const res = await app.inject({
      method: 'PUT',
      url: PROFILE,
      payload: { nameCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES + 1), aboutCiphertext: ciphertext(1) },
      headers: { authorization },
    })
    expect(res.statusCode).toBe(400)
    const body = res.json() as ErrorBody
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message).toContain('nameCiphertext')
    expect(h.writes).toEqual([])
  })

  it('AC4 boundary: exactly 4 KiB of name and about ciphertext is accepted', async () => {
    const h = harness()
    app = h.app
    const res = await app.inject({
      method: 'PUT',
      url: PROFILE,
      payload: { nameCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES), aboutCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES, 2) },
      headers: { authorization },
    })
    expect(res.statusCode).toBe(204)
    expect(h.writes).toHaveLength(1)
    expect(h.writes[0]?.aci).toBe(ACI)
    expect(h.writes[0]?.write.nameCiphertext.length).toBe(PROFILE_CIPHERTEXT_MAX_BYTES)
    expect(h.writes[0]?.write.avatarKey).toBeNull()
  })

  it('names aboutCiphertext when it is the oversized field', async () => {
    app = harness().app
    const res = await app.inject({
      method: 'PUT',
      url: PROFILE,
      payload: { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES + 2) },
      headers: { authorization },
    })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain('aboutCiphertext')
  })

  it.each([
    ['an unknown key', { nameCiphertext: 'AA==', aboutCiphertext: 'AA==', name: 'Rowan' }],
    ['a missing aboutCiphertext', { nameCiphertext: 'AA==' }],
    ['a non-base64 nameCiphertext', { nameCiphertext: 'not base64!', aboutCiphertext: 'AA==' }],
    ['an empty nameCiphertext', { nameCiphertext: '', aboutCiphertext: 'AA==' }],
    ['a nameCiphertext far over the cap', { nameCiphertext: 'A'.repeat(6000), aboutCiphertext: 'AA==' }],
    ['a non-canonical base64 nameCiphertext', { nameCiphertext: 'AB==', aboutCiphertext: 'AA==' }],
    ['a client-made avatarKey', { nameCiphertext: 'AA==', aboutCiphertext: 'AA==', avatarKey: 'mine.jpg' }],
    ['an avatarKey under the upper-cased caller aci (never minted)', { nameCiphertext: 'AA==', aboutCiphertext: 'AA==', avatarKey: newAvatarKey(ACI).replace(ACI, ACI.toUpperCase()) }],
  ])('rejects PUT /v1/profile with %s as 400', async (_what, payload) => {
    const h = harness()
    app = h.app
    const res = await app.inject({ method: 'PUT', url: PROFILE, payload, headers: { authorization } })
    expect(res.statusCode).toBe(400)
    expect(h.writes).toEqual([])
  })

  it('rejects an avatarKey minted for another account, so a caller cannot make the server delete someone else\'s avatar', async () => {
    const h = harness()
    app = h.app
    const res = await app.inject({
      method: 'PUT',
      url: PROFILE,
      payload: { nameCiphertext: 'AA==', aboutCiphertext: 'AA==', avatarKey: newAvatarKey(OTHER_ACI) },
      headers: { authorization },
    })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain('avatarKey')
    expect(h.writes).toEqual([])
  })

  it('PUT answers 400 naming avatarKey when the store finds no unclaimed issued key to claim', async () => {
    const h = harness(new InMemoryObjectStore(), { upsert: { kind: 'avatar-not-issued' } })
    app = h.app
    const res = await app.inject({
      method: 'PUT',
      url: PROFILE,
      payload: { nameCiphertext: 'AA==', aboutCiphertext: 'AA==', avatarKey: newAvatarKey(ACI) },
      headers: { authorization },
    })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain('avatarKey')
  })

  it('POST upload-url records the key as issued to the caller before handing out its URL', async () => {
    const h = harness()
    app = h.app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(h.issued).toEqual([{ aci: ACI, avatarKey: (res.json() as UploadBody).avatarKey }])
  })

  it('POST upload-url answers 429 RATE_LIMITED with retryAfter when the account holds too many unclaimed keys', async () => {
    const h = harness(new InMemoryObjectStore(), { issue: { kind: 'too-many-pending' } })
    app = h.app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(429)
    const body = res.json() as ErrorBody & { retryAfter: number }
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBe(AVATAR_UPLOAD_CLAIM_SECONDS)
  })

  it('POST upload-url deletes the objects of the expired keys the sweep returns, before issuing', async () => {
    const objects = new InMemoryObjectStore()
    const stale = newAvatarKey(OTHER_ACI)
    const staleUpload = objects.signedUploadUrl(stale, 3, 60)
    expect(objects.putViaUploadUrl(staleUpload.url, Buffer.from('old'))).toBe('stored')
    const h = harness(objects, { expired: [stale] })
    app = h.app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(h.sweeps()).toBe(1)
    expect(objects.keys()).toEqual([])
  })

  it('POST upload-url deletes again the objects of the due deferred re-deletes the sweep returns', async () => {
    const objects = new InMemoryObjectStore()
    const dropped = newAvatarKey(OTHER_ACI)
    expect(objects.putViaUploadUrl(objects.signedUploadUrl(dropped, 3, 60).url, Buffer.from('old'))).toBe('stored')
    const h = harness(objects, { due: [dropped] })
    app = h.app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(h.deletionSweeps()).toBe(1)
    expect(objects.keys()).toEqual([])
  })

  it('POST upload-url returns a fresh caller-owned key and a PUT URL whose signed length is the declared size', async () => {
    const objects = new InMemoryObjectStore()
    app = harness(objects).app
    const post = () => app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 1234 }, headers: { authorization } })
    const first = await post()
    const second = await post()
    expect(first?.statusCode).toBe(200)
    const a = first?.json() as UploadBody
    const b = second?.json() as UploadBody
    expect(a.avatarKey).toMatch(new RegExp(`^avatars/${ACI}/[A-Za-z0-9_-]{22}$`))
    expect(b.avatarKey).not.toBe(a.avatarKey)
    expect(a.uploadHeaders).toEqual({ 'content-length': '1234' })
    expect(objects.putViaUploadUrl(a.uploadUrl, Buffer.alloc(1234))).toBe('stored')
    expect(objects.keys()).toEqual([a.avatarKey])
  })

  it.each([
    ['1 MiB + 1 byte', { contentLength: AVATAR_MAX_BYTES + 1 }],
    ['zero bytes', { contentLength: 0 }],
    ['a string length', { contentLength: '100' }],
    ['no length', {}],
    ['a client-chosen key', { contentLength: 10, avatarKey: 'avatars/x' }],
  ])('rejects POST upload-url with %s as 400', async (_what, payload) => {
    app = harness().app
    expect((await app.inject({ method: 'POST', url: UPLOAD_URL, payload, headers: { authorization } })).statusCode).toBe(400)
  })

  it('answers POST upload-url with 503 UNAVAILABLE when no object store is configured', async () => {
    app = harness(new UnconfiguredObjectStore()).app
    const res = await app.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: 10 }, headers: { authorization } })
    expect(res.statusCode).toBe(503)
    expect((res.json() as ErrorBody).error.code).toBe('UNAVAILABLE')
  })

  it('GET answers 404 NOT_FOUND for an account without a profile, and 400 for a malformed aci', async () => {
    app = harness().app
    const missing = await app.inject({ method: 'GET', url: `${PROFILE}/${OTHER_ACI}`, headers: { authorization } })
    expect(missing.statusCode).toBe(404)
    expect((missing.json() as ErrorBody).error.code).toBe('NOT_FOUND')
    expect((await app.inject({ method: 'GET', url: `${PROFILE}/not-an-aci`, headers: { authorization } })).statusCode).toBe(400)
  })

  it('MSGR-11.48: GET serves the opaque per-write version as updatedAt, never the owner\'s write time (the strict response schema must not drop it)', async () => {
    // A row that also carries its write time, as the table does: the route
    // must serve the opaque version and nothing that reveals when it was written.
    const writtenAt = new Date('2026-10-23T12:34:56.789Z')
    const row = {
      nameCiphertext: Buffer.from([1]),
      aboutCiphertext: Buffer.from([2]),
      avatarKey: null,
      flagsCiphertext: null,
      identityKey: Buffer.from([5, 1]),
      version: 'q3Xv9TzR0bLw7mKc1aYdEg',
      updatedAt: writtenAt,
    }
    const stored: StoredProfile = row
    app = harness(new InMemoryObjectStore(), { stored }).app
    const res = await app.inject({ method: 'GET', url: `${PROFILE}/${OTHER_ACI}`, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as ProfileOut
    expect(body.updatedAt).toBe('q3Xv9TzR0bLw7mKc1aYdEg')
    expect(body.updatedAt).not.toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(res.body).not.toContain(writtenAt.toISOString())
    expect(res.body).not.toContain(String(writtenAt.getTime()))
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_profile_routes'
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
    await pool.query('TRUNCATE registration_sessions, messages, accounts, avatar_deletions CASCADE')
    objects = new InMemoryObjectStore()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: objects })
  })

  const IDENTITY_KEY = Buffer.from([5, ...Array.from({ length: 32 }, (_, i) => 200 - i)])

  async function account(e164: string): Promise<string> {
    const result = await accounts.register({
      sessionId: await insertVerifiedSession(pool, e164),
      identityKey: IDENTITY_KEY,
      registrationId: 1,
      deviceName: 'test',
      devicePassword: PASSWORD,
    })
    if (result.kind !== 'registered') throw new Error(`expected registered, got ${result.kind}`)
    return result.aci
  }

  async function uploadAvatar(aci: string, bytes: Buffer): Promise<string> {
    const res = await app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: bytes.length }, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const upload = res?.json() as UploadBody
    expect(objects.putViaUploadUrl(upload.uploadUrl, bytes)).toBe('stored')
    return upload.avatarKey
  }

  async function putProfile(aci: string, payload: Record<string, unknown>): Promise<number | undefined> {
    const res = await app?.inject({ method: 'PUT', url: PROFILE, payload, headers: { authorization: basic(aci, 1, PASSWORD) } })
    return res?.statusCode
  }

  it('AC1: GET /v1/profile/{aci} returns byte-identical ciphertexts plus the identity key; the row holds only ciphertext', async () => {
    const aci = await account('+15550700001')
    const reader = await account('+15550700002')
    const name = ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES, 7)
    const about = ciphertext(57, 9)
    expect(await putProfile(aci, { nameCiphertext: name, aboutCiphertext: about })).toBe(204)

    // Any authenticated account may read it; the aci is matched case-insensitively.
    const res = await app?.inject({ method: 'GET', url: `${PROFILE}/${aci.toUpperCase()}`, headers: { authorization: basic(reader, 1, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const body = res?.json() as ProfileOut
    expect(body.nameCiphertext).toBe(name)
    expect(body.aboutCiphertext).toBe(about)
    expect(body.identityKey).toBe(IDENTITY_KEY.toString('base64'))
    expect(body.avatarUrl).toBeUndefined()

    const { rows } = await pool.query<{ name_ciphertext: Buffer }>('SELECT name_ciphertext FROM profiles WHERE aci = $1', [aci])
    expect(rows[0]?.name_ciphertext.equals(Buffer.from(name, 'base64'))).toBe(true)
    const { rows: cols } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'profiles' ORDER BY ordinal_position`,
      [schema],
    )
    expect(cols.map((c) => c.column_name)).toEqual(['aci', 'name_ciphertext', 'about_ciphertext', 'avatar_key', 'updated_at', 'version', 'flags_ciphertext'])
  })

  it('serves the avatar through a signed GET URL valid 10 minutes', async () => {
    const aci = await account('+15550700003')
    const avatar = Buffer.from('already-encrypted-avatar')
    const avatarKey = await uploadAvatar(aci, avatar)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey })).toBe(204)
    const res = await app?.inject({ method: 'GET', url: `${PROFILE}/${aci}`, headers: { authorization: basic(aci, 1, PASSWORD) } })
    const { avatarUrl } = res?.json() as ProfileOut
    expect(avatarUrl).toBeDefined()
    const expires = Number(new URL(avatarUrl ?? '').searchParams.get('expires'))
    expect(expires - Math.floor(Date.now() / 1000)).toBeGreaterThan(AVATAR_GET_URL_TTL_SECONDS - 30)
    expect(expires - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(AVATAR_GET_URL_TTL_SECONDS)
    expect(objects.getViaUrl(avatarUrl ?? '')?.equals(avatar)).toBe(true)
  })

  it('AC3: an avatar replaced twice leaves only the latest object key in the store', async () => {
    const aci = await account('+15550700004')
    const keyA = await uploadAvatar(aci, Buffer.from('avatar-a'))
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: keyA })).toBe(204)
    const keyB = await uploadAvatar(aci, Buffer.from('avatar-b'))
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: keyB })).toBe(204)
    const keyC = await uploadAvatar(aci, Buffer.from('avatar-c'))
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: keyC })).toBe(204)
    expect(objects.keys()).toEqual([keyC])
    // Rewriting the profile with the same key keeps the object.
    expect(await putProfile(aci, { nameCiphertext: 'Aw==', aboutCiphertext: 'Ag==', avatarKey: keyC })).toBe(204)
    expect(objects.keys()).toEqual([keyC])
  })

  it('removing the avatar (a write without avatarKey) deletes its object', async () => {
    const aci = await account('+15550700005')
    const key = await uploadAvatar(aci, Buffer.from('avatar'))
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: key })).toBe(204)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==' })).toBe(204)
    expect(objects.keys()).toEqual([])
    const { rows } = await pool.query<{ avatar_key: string | null }>('SELECT avatar_key FROM profiles WHERE aci = $1', [aci])
    expect(rows[0]?.avatar_key).toBeNull()
  })

  it('a profile write never touches another account\'s avatar', async () => {
    const owner = await account('+15550700006')
    const other = await account('+15550700007')
    const ownerKey = await uploadAvatar(owner, Buffer.from('owner'))
    expect(await putProfile(owner, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: ownerKey })).toBe(204)
    expect(await putProfile(other, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: ownerKey })).toBe(400)
    expect(await putProfile(other, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==' })).toBe(204)
    expect(objects.keys()).toEqual([ownerKey])
  })

  it('PUT refuses an avatarKey upload-url never issued, even under the caller\'s own prefix or an upper-case aci', async () => {
    const aci = await account('+15550700008')
    const issued = await uploadAvatar(aci, Buffer.from('issued'))
    const suffix = issued.split('/')[2] ?? ''
    for (const avatarKey of [newAvatarKey(aci), `avatars/${aci.toUpperCase()}/${suffix}`]) {
      expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey }), avatarKey).toBe(400)
    }
    const { rows } = await pool.query('SELECT 1 FROM profiles WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  it('an upload never claimed within the claim window is swept (row and object) by the next upload-url call', async () => {
    const aci = await account('+15550700010')
    const abandoned = await uploadAvatar(aci, Buffer.from('abandoned'))
    await pool.query(`UPDATE avatar_uploads SET issued_at = now() - make_interval(secs => $2 + 1) WHERE avatar_key = $1`, [abandoned, AVATAR_UPLOAD_CLAIM_SECONDS])
    const fresh = await uploadAvatar(aci, Buffer.from('fresh'))
    expect(objects.keys()).toEqual([fresh])
    // The swept key can no longer become the avatar.
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: abandoned })).toBe(400)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: fresh })).toBe(204)
    const { rows } = await pool.query('SELECT 1 FROM avatar_uploads WHERE aci = $1', [aci])
    expect(rows).toEqual([])
  })

  /** Issue a key, upload through its URL and return both: the URL stays usable until it expires. */
  async function issueAndUpload(aci: string, bytes: Buffer): Promise<{ avatarKey: string, uploadUrl: string }> {
    const res = await app?.inject({ method: 'POST', url: UPLOAD_URL, payload: { contentLength: bytes.length }, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    const upload = res?.json() as UploadBody
    expect(objects.putViaUploadUrl(upload.uploadUrl, bytes)).toBe('stored')
    return { avatarKey: upload.avatarKey, uploadUrl: upload.uploadUrl }
  }

  it.each([
    ['replaced', true],
    ['removed', false],
  ])('an avatar %s while its upload URL is still live is deleted again once the URL is dead, even if re-uploaded', async (_label, replace) => {
    const aci = await account(replace ? '+15550700011' : '+15550700012')
    const bytes = Buffer.from('avatar-k')
    const k = await issueAndUpload(aci, bytes)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: k.avatarKey })).toBe(204)
    const next = replace ? await uploadAvatar(aci, Buffer.from('avatar-k2')) : undefined
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', ...(next === undefined ? {} : { avatarKey: next }) })).toBe(204)
    expect(objects.keys()).not.toContain(k.avatarKey)
    // The presigned PUT is reusable until it expires: the object comes back,
    // and neither profiles nor avatar_uploads points at it any more.
    expect(objects.putViaUploadUrl(k.uploadUrl, bytes)).toBe('stored')
    expect(objects.keys()).toContain(k.avatarKey)
    // The deferred re-delete runs once every URL for the key is dead.
    await pool.query(`UPDATE avatar_deletions SET delete_after = now() - interval '1 second' WHERE avatar_key = $1`, [k.avatarKey])
    await uploadAvatar(aci, Buffer.from('trigger'))
    expect(objects.keys()).not.toContain(k.avatarKey)
    const { rows } = await pool.query('SELECT 1 FROM avatar_deletions WHERE avatar_key = $1', [k.avatarKey])
    expect(rows).toEqual([])
    if (next !== undefined) expect(objects.keys()).toContain(next)
  })

  it('a deferred re-delete waits for the upload URL to die: before delete_after the re-uploaded object stays', async () => {
    const aci = await account('+15550700013')
    const bytes = Buffer.from('avatar-k')
    const k = await issueAndUpload(aci, bytes)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: k.avatarKey })).toBe(204)
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==' })).toBe(204)
    expect(objects.putViaUploadUrl(k.uploadUrl, bytes)).toBe('stored')
    await uploadAvatar(aci, Buffer.from('trigger'))
    expect(objects.keys()).toContain(k.avatarKey)
    const { rows } = await pool.query('SELECT 1 FROM avatar_deletions WHERE avatar_key = $1', [k.avatarKey])
    expect(rows).toHaveLength(1)
  })

  it('deleting the account removes uploaded objects that never became its avatar', async () => {
    const aci = await account('+15550700009')
    const current = await uploadAvatar(aci, Buffer.from('current'))
    expect(await putProfile(aci, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey: current })).toBe(204)
    // A client that crashed between uploading and writing its profile, twice.
    await uploadAvatar(aci, Buffer.from('abandoned-1'))
    await uploadAvatar(aci, Buffer.from('abandoned-2'))
    expect(objects.keys()).toHaveLength(3)
    const res = await app?.inject({ method: 'DELETE', url: '/v1/accounts/me', headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res?.statusCode).toBe(204)
    expect(objects.keys()).toEqual([])
  })

  async function getProfile(aci: string, reader: string): Promise<ProfileOut> {
    const res = await app?.inject({ method: 'GET', url: `${PROFILE}/${aci}`, headers: { authorization: basic(reader, 1, PASSWORD) } })
    expect(res?.statusCode).toBe(200)
    return res?.json() as ProfileOut
  }

  /** The bytes behind a profile's avatarUrl, fetched the way a client would. */
  function fetchAvatar(body: ProfileOut): Buffer | undefined {
    expect(body.avatarUrl).toBeDefined()
    return objects.getViaUrl(body.avatarUrl ?? '')
  }

  it('MSGR-2.13 AC1: another authenticated client fetching the profile gets the byte-identical avatar ciphertext', async () => {
    const owner = await account('+15550701301')
    const reader = await account('+15550701302')
    // Every byte value, so any re-encoding (utf8, base64, trimming) shows up.
    const avatar = Buffer.from(Array.from({ length: 4096 }, (_, i) => (i * 131 + 7) % 256))
    const avatarKey = await uploadAvatar(owner, avatar)
    expect(await putProfile(owner, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey })).toBe(204)
    const fetched = fetchAvatar(await getProfile(owner, reader))
    expect(fetched?.equals(avatar)).toBe(true)
  })

  it('MSGR-2.13 AC2: an avatar-only update changes updatedAt and the served ciphertext for another client', async () => {
    const owner = await account('+15550701303')
    const reader = await account('+15550701304')
    const name = ciphertext(40, 3)
    const about = ciphertext(20, 4)
    const avatarA = Buffer.from('avatar-ciphertext-A')
    const avatarB = Buffer.from('avatar-ciphertext-B')
    expect(await putProfile(owner, { nameCiphertext: name, aboutCiphertext: about, avatarKey: await uploadAvatar(owner, avatarA) })).toBe(204)
    const before = await getProfile(owner, reader)
    expect(fetchAvatar(before)?.equals(avatarA)).toBe(true)

    // Name and about held constant: only the avatar changes.
    expect(await putProfile(owner, { nameCiphertext: name, aboutCiphertext: about, avatarKey: await uploadAvatar(owner, avatarB) })).toBe(204)
    const after = await getProfile(owner, reader)
    expect(after.nameCiphertext).toBe(before.nameCiphertext)
    expect(after.aboutCiphertext).toBe(before.aboutCiphertext)
    // avatarUrl is deliberately not compared: it is re-signed on every GET, so it
    // differs even without an update and would prove nothing.
    // updatedAt is an opaque token (MSGR-11.48): compared for equality, never ordered.
    expect(after.updatedAt).not.toBe(before.updatedAt)
    expect(fetchAvatar(after)?.equals(avatarB)).toBe(true)

    // And an unchanged profile keeps its signal, so a client can skip re-downloading.
    expect((await getProfile(owner, reader)).updatedAt).toBe(after.updatedAt)
  })

  it('MSGR-2.13 AC3: storage holds the avatar only as the uploaded ciphertext: neither the plaintext nor the key that opens it appears in any row or object', async () => {
    const owner = await account('+15550701305')
    const reader = await account('+15550701306')
    // The client side, simulated: a distinctive plaintext image and a key that never leaves the test.
    const plaintext = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('MSGR-2.13 plaintext avatar marker: this sentence must never be stored by the relay'),
    ])
    const key = randomBytes(plaintext.length)
    const sealed = Buffer.from(plaintext.map((byte, i) => byte ^ (key[i] ?? 0)))
    const avatarKey = await uploadAvatar(owner, sealed)
    expect(await putProfile(owner, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==', avatarKey })).toBe(204)

    const needles: Array<[string, Buffer]> = [
      ['plaintext', plaintext],
      ['plaintext base64', Buffer.from(plaintext.toString('base64'))],
      ['key', key],
      ['key base64', Buffer.from(key.toString('base64'))],
    ]
    const leaks = (haystack: Buffer): string[] => needles.filter(([, needle]) => haystack.includes(needle)).map(([what]) => what)
    // Non-vacuous: the search finds what it is looking for.
    expect(leaks(Buffer.concat([Buffer.from('x'), plaintext, key]))).toEqual(['plaintext', 'key'])

    // Every stored object: only the avatar, holding the uploaded ciphertext verbatim.
    expect(objects.keys()).toEqual([avatarKey])
    const blob = objects.getViaUrl(objects.signedGetUrl(avatarKey, 60))
    expect(blob?.equals(sealed)).toBe(true)
    expect(leaks(blob ?? Buffer.alloc(0))).toEqual([])
    expect(fetchAvatar(await getProfile(owner, reader))?.equals(sealed)).toBe(true)

    // Every row of every table in the schema, each value as bytes.
    const { rows: tables } = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
      [schema],
    )
    expect(tables.map((t) => t.table_name)).toContain('profiles')
    for (const { table_name: table } of tables) {
      const { rows } = await pool.query<Record<string, unknown>>(`SELECT * FROM "${table}"`)
      for (const row of rows) {
        for (const [column, value] of Object.entries(row)) {
          const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value instanceof Date ? value.toISOString() : JSON.stringify(value) ?? '')
          expect(leaks(bytes), `${table}.${column}`).toEqual([])
        }
      }
    }
    // And no column exists that could hold a key to decrypt it.
    const { rows: cols } = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'profiles' ORDER BY ordinal_position`,
      [schema],
    )
    expect(cols.map((c) => c.column_name)).toEqual(['aci', 'name_ciphertext', 'about_ciphertext', 'avatar_key', 'updated_at', 'version', 'flags_ciphertext'])
  })

  it('MSGR-11.48: updatedAt is a fresh opaque token per write (two back-to-back writes included) that never reveals the write time', async () => {
    const owner = await account('+15550711481')
    const reader = await account('+15550711482')
    const tokens: string[] = []
    // Back to back, same content: the 1 ms bump existed for exactly this case,
    // and a random token covers it without serving a clock.
    for (let i = 0; i < 3; i += 1) {
      expect(await putProfile(owner, { nameCiphertext: 'AQ==', aboutCiphertext: 'Ag==' })).toBe(204)
      const res = await app?.inject({ method: 'GET', url: `${PROFILE}/${owner}`, headers: { authorization: basic(reader, 1, PASSWORD) } })
      expect(res?.statusCode).toBe(200)
      const body = res?.json() as ProfileOut
      const { rows } = await pool.query<{ updated_at: Date, version: string }>('SELECT updated_at, version FROM profiles WHERE aci = $1', [owner])
      const writtenAt = rows[0]?.updated_at ?? new Date(Number.NaN)
      expect(body.updatedAt).toMatch(/^[A-Za-z0-9_-]{22}$/)
      expect(body.updatedAt).toBe(rows[0]?.version)
      expect(res?.body).not.toContain(writtenAt.toISOString())
      expect(res?.body).not.toContain(String(writtenAt.getTime()))
      tokens.push(body.updatedAt)
    }
    expect(new Set(tokens).size).toBe(tokens.length)
    // No write in between: the same token, so a client can skip re-downloading.
    expect((await getProfile(owner, reader)).updatedAt).toBe(tokens[tokens.length - 1])
  })
})
