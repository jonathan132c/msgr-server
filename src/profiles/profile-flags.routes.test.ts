import { randomBytes } from 'node:crypto'
import Fastify from 'fastify'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AccountStore, PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import type { DeviceCheck } from '../accounts/account-store.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { announceDbSkip, insertVerifiedSession, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { InMemoryObjectStore } from './object-store.js'
import type { ProfileWrite, StoredProfile } from './profile-store.js'
import { PROFILE_CIPHERTEXT_MAX_BYTES, registerProfileRoutes } from './routes.js'

// The sealed profile flags blob (MSGR-33.2-SERVER): an optional flagsCiphertext on PUT /v1/profile,
// served by GET /v1/profile/:aci only when stored. The server never opens it. The keep-on-omit rule
// lives in SQL (ProfileStore.upsertProfile), so only the database half can prove it.

const DB_SUITE = 'profile flags routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PROFILE = '/v1/profile'
const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const OTHER_ACI = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface ProfileOut {
  nameCiphertext: string
  aboutCiphertext: string
  updatedAt: string
  flagsCiphertext?: unknown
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

describe('profile flags: wiring and validation (stub store, no database)', () => {
  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return aci === ACI && deviceId === PRIMARY_DEVICE_ID && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }
  const authorization = basic(ACI, PRIMARY_DEVICE_ID, PASSWORD)

  /** The routes over a stub store with buildApp's strict ajv; records every write. */
  function harness(stored?: StoredProfile) {
    const writes: ProfileWrite[] = []
    const built = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerProfileRoutes(scope, {
        profiles: {
          upsertProfile: async (_aci: string, write: ProfileWrite) => {
            writes.push(write)
            return { kind: 'saved' as const, previousAvatarKey: null }
          },
          getProfile: async () => stored,
          issueAvatarUpload: async () => ({ kind: 'issued' as const }),
          sweepExpiredAvatarUploads: async () => [],
          sweepDueAvatarDeletions: async () => [],
        },
        objects: new InMemoryObjectStore(),
      })
    })
    return { app: built, writes }
  }

  async function put(h: ReturnType<typeof harness>, payload: Record<string, unknown>) {
    return h.app.inject({ method: 'PUT', url: PROFILE, payload, headers: { authorization } })
  }

  it('AC1: a flagsCiphertext is decoded and handed to the store as the exact bytes; an absent one is null (keep)', async () => {
    const h = harness()
    app = h.app
    const flags = randomBytes(61)
    expect((await put(h, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), flagsCiphertext: flags.toString('base64') })).statusCode).toBe(204)
    expect((await put(h, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1) })).statusCode).toBe(204)
    expect(h.writes[0]?.flagsCiphertext?.equals(flags)).toBe(true)
    expect(h.writes[1]?.flagsCiphertext).toBeNull()
  })

  it('AC2: a flagsCiphertext of 4 KiB + 1 byte is 400 naming the field, and nothing is written', async () => {
    const h = harness()
    app = h.app
    const res = await put(h, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), flagsCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES + 1) })
    expect(res.statusCode).toBe(400)
    const body = res.json() as ErrorBody
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message).toContain('flagsCiphertext')
    expect(h.writes).toEqual([])
  })

  it('AC2 boundary: exactly 4 KiB of flagsCiphertext is accepted', async () => {
    const h = harness()
    app = h.app
    const res = await put(h, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), flagsCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES) })
    expect(res.statusCode).toBe(204)
    expect(h.writes[0]?.flagsCiphertext?.length).toBe(PROFILE_CIPHERTEXT_MAX_BYTES)
  })

  it.each([
    ['null', { flagsCiphertext: null }],
    ['the snake_case name', { flags_ciphertext: 'AA==' }],
    ['an empty string', { flagsCiphertext: '' }],
    ['non-base64', { flagsCiphertext: 'not base64!' }],
    ['non-canonical base64', { flagsCiphertext: 'AB==' }],
  ])('rejects flagsCiphertext as %s with 400 and writes nothing', async (_what, extra) => {
    const h = harness()
    app = h.app
    const res = await put(h, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), ...extra })
    expect(res.statusCode).toBe(400)
    expect(h.writes).toEqual([])
  })

  it('AC1: GET serves flagsCiphertext as base64 from the stored bytes, and omits the field (never null) when none is stored', async () => {
    const flags = randomBytes(61)
    const row = (flagsCiphertext: Buffer | null): StoredProfile => ({
      nameCiphertext: Buffer.from([1]),
      aboutCiphertext: Buffer.from([2]),
      avatarKey: null,
      flagsCiphertext,
      identityKey: Buffer.from([5, 1]),
      version: 'q3Xv9TzR0bLw7mKc1aYdEg',
    })
    app = harness(row(flags)).app
    const withFlags = await app.inject({ method: 'GET', url: `${PROFILE}/${OTHER_ACI}`, headers: { authorization } })
    expect(withFlags.statusCode).toBe(200)
    expect((withFlags.json() as ProfileOut).flagsCiphertext).toBe(flags.toString('base64'))
    await app.close()
    app = harness(row(null)).app
    const without = await app.inject({ method: 'GET', url: `${PROFILE}/${OTHER_ACI}`, headers: { authorization } })
    expect(without.statusCode).toBe(200)
    expect(Object.hasOwn(without.json() as object, 'flagsCiphertext')).toBe(false)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_profile_flags_routes'
  let pool: Pool
  let accounts: AccountStore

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
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool }, objectStore: new InMemoryObjectStore() })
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

  async function put(aci: string, payload: Record<string, unknown>) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'PUT', url: PROFILE, payload, headers: { authorization: basic(aci, 1, PASSWORD) } })
  }

  async function read(target: string, reader: string): Promise<ProfileOut> {
    const res = await app?.inject({ method: 'GET', url: `${PROFILE}/${target}`, headers: { authorization: basic(reader, 1, PASSWORD) } })
    expect(res?.statusCode, res?.body).toBe(200)
    return res?.json() as ProfileOut
  }

  async function row(aci: string): Promise<{ flags_ciphertext: Buffer | null, name_ciphertext: Buffer, version: string } | undefined> {
    const { rows } = await pool.query<{ flags_ciphertext: Buffer | null, name_ciphertext: Buffer, version: string }>(
      'SELECT flags_ciphertext, name_ciphertext, version FROM profiles WHERE aci = $1',
      [aci],
    )
    return rows[0]
  }

  it('AC1: PUT with flagsCiphertext then GET by another account returns it byte-identical; the row holds the same bytes', async () => {
    const aci = await account('+15550800001')
    const reader = await account('+15550800002')
    const flags = randomBytes(61).toString('base64')
    expect((await put(aci, { nameCiphertext: ciphertext(40), aboutCiphertext: ciphertext(20), flagsCiphertext: flags })).statusCode).toBe(204)

    expect((await read(aci, reader)).flagsCiphertext).toBe(flags)
    expect((await row(aci))?.flags_ciphertext?.equals(Buffer.from(flags, 'base64'))).toBe(true)
  })

  it('AC1: a later PUT without the field keeps the stored flags; a PUT with a new one replaces them', async () => {
    const aci = await account('+15550800003')
    const flags = randomBytes(61).toString('base64')
    const replacement = randomBytes(61).toString('base64')
    const name = ciphertext(40, 3)
    expect((await put(aci, { nameCiphertext: ciphertext(40), aboutCiphertext: ciphertext(20), flagsCiphertext: flags })).statusCode).toBe(204)
    const first = await read(aci, aci)

    // The second write really landed (name and version changed) and still left the flags alone.
    expect((await put(aci, { nameCiphertext: name, aboutCiphertext: ciphertext(20) })).statusCode).toBe(204)
    const kept = await read(aci, aci)
    expect(kept.nameCiphertext).toBe(name)
    expect(kept.updatedAt).not.toBe(first.updatedAt)
    expect(kept.flagsCiphertext).toBe(flags)

    expect((await put(aci, { nameCiphertext: name, aboutCiphertext: ciphertext(20), flagsCiphertext: replacement })).statusCode).toBe(204)
    expect((await read(aci, aci)).flagsCiphertext).toBe(replacement)
  })

  it('a profile written without flags has no flagsCiphertext key at all, never null', async () => {
    const aci = await account('+15550800004')
    expect((await put(aci, { nameCiphertext: ciphertext(40), aboutCiphertext: ciphertext(20) })).statusCode).toBe(204)
    const body = await read(aci, aci)
    expect(Object.hasOwn(body, 'flagsCiphertext')).toBe(false)
    expect((await row(aci))?.flags_ciphertext).toBeNull()
  })

  it('AC2: an oversized flagsCiphertext is 400 and leaves the stored profile (flags, name, version) unchanged', async () => {
    const aci = await account('+15550800005')
    const flags = randomBytes(61).toString('base64')
    const name = ciphertext(40)
    expect((await put(aci, { nameCiphertext: name, aboutCiphertext: ciphertext(20), flagsCiphertext: flags })).statusCode).toBe(204)
    const before = await row(aci)

    const res = await put(aci, { nameCiphertext: ciphertext(40, 9), aboutCiphertext: ciphertext(20), flagsCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES + 1) })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain('flagsCiphertext')
    const after = await row(aci)
    expect(after?.flags_ciphertext?.equals(Buffer.from(flags, 'base64'))).toBe(true)
    expect(after?.name_ciphertext.equals(Buffer.from(name, 'base64'))).toBe(true)
    expect(after?.version).toBe(before?.version)
  })

  it('AC2: an oversized flagsCiphertext creates no profile for an account that had none; exactly 4 KiB is stored', async () => {
    const aci = await account('+15550800006')
    const refused = await put(aci, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), flagsCiphertext: ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES + 1) })
    expect(refused.statusCode).toBe(400)
    expect(await row(aci)).toBeUndefined()

    const biggest = ciphertext(PROFILE_CIPHERTEXT_MAX_BYTES, 5)
    expect((await put(aci, { nameCiphertext: ciphertext(1), aboutCiphertext: ciphertext(1), flagsCiphertext: biggest })).statusCode).toBe(204)
    expect((await row(aci))?.flags_ciphertext?.equals(Buffer.from(biggest, 'base64'))).toBe(true)
  })
})
