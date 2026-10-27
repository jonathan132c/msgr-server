import { randomBytes, randomUUID } from 'node:crypto'
import { KEMKeyPair, PrivateKey } from '@signalapp/libsignal-client'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { loadRetainedPrekeyVectors } from '../testing/prekey-vectors.js'
import { KYBER_KEY_TYPE, KYBER_PUBLIC_KEY_BYTES, KYBER_RAW_KEY_BYTES } from './routes.js'

const DB_SUITE = 'prekey routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const KEYS = '/v1/keys'
const COUNT = '/v1/keys/count'
const PASSWORD = 'device-password-0123456789abcdef'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

interface WireKey {
  keyId: number
  publicKey: string
  signature?: string
}

interface BundleBody {
  identityKey: string
  devices: Array<{ deviceId: number, registrationId: number, signedPreKey: WireKey, preKey?: WireKey, pqPreKey: WireKey }>
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}
// Every key below is native libsignal output (MSGR-1.10), never random bytes, in its
// wire form: Curve25519 serialized (0x05 + 32 bytes), Kyber-1024 raw (serialize()
// without its 0x08 type byte, 1568 bytes).
function curve(): Buffer {
  return Buffer.from(PrivateKey.generate().getPublicKey().serialize())
}
function kyber(): Buffer {
  return Buffer.from(KEMKeyPair.generate().getPublicKey().serialize()).subarray(1)
}

/** A client identity key pair: the private half signs prekeys and never leaves the test. */
interface Identity {
  readonly privateKey: PrivateKey
  /** The 33-byte serialized public identity key, as uploaded and registered. */
  readonly publicKey: Buffer
}
function newIdentity(): Identity {
  const privateKey = PrivateKey.generate()
  return { privateKey, publicKey: Buffer.from(privateKey.getPublicKey().serialize()) }
}
/**
 * A prekey with the identity's XEdDSA signature over its SERIALIZED public key, as
 * libsignal clients send it: a raw (1568-byte) Kyber key's signature covers 0x08 || raw.
 */
function signedKey(identity: Identity, keyId: number, publicKey: Buffer): WireKey {
  const serialized = publicKey.length === KYBER_PUBLIC_KEY_BYTES ? Buffer.concat([Buffer.from([KYBER_KEY_TYPE]), publicKey]) : publicKey
  return { keyId, publicKey: b64(publicKey), signature: b64(identity.privateKey.sign(Uint8Array.from(serialized))) }
}

/** A valid PUT /keys body for identity, with n one-time keys of each kind unless overridden. */
function uploadBody(identity: Identity, extra: Record<string, unknown> = {}, n = 0): Record<string, unknown> {
  return {
    identityKey: b64(identity.publicKey),
    signedPreKey: signedKey(identity, 1, curve()),
    pqLastResortPreKey: signedKey(identity, 500, kyber()),
    oneTimePreKeys: Array.from({ length: n }, (_, i) => ({ keyId: i + 1, publicKey: b64(curve()) })),
    pqOneTimePreKeys: Array.from({ length: n }, (_, i) => signedKey(identity, i + 1, kyber())),
    ...extra,
  }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that never moves, so every request below is "inside one minute" by construction. */
function frozenClock(): () => number {
  const t = Date.now()
  return () => t
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('prekey routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers all three routes behind device auth when accounts deps are given', async () => {
    app = withIdlePool()
    const routes: Array<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
      // A full native body clears the schema bounds and reaches auth.
      { method: 'PUT', url: KEYS, payload: uploadBody(newIdentity(), {}, 2) },
      { method: 'GET', url: COUNT },
      { method: 'GET', url: `${KEYS}/${aci}/1` },
      { method: 'GET', url: `${KEYS}/${aci}/*` },
    ]
    for (const route of routes) expect((await app.inject(route)).statusCode, `${route.method} ${route.url}`).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: COUNT })).statusCode).toBe(404)
  })

  it.each([
    ['an unknown body key', { extra: true }],
    ['a non-base64 identityKey', { identityKey: '!!not base64!!' }],
    ['a missing pqLastResortPreKey', { pqLastResortPreKey: undefined }],
    ['a signed prekey without a signature', { signedPreKey: { keyId: 1, publicKey: b64(curve()) } }],
    ['an empty signature', { signedPreKey: { keyId: 1, publicKey: b64(curve()), signature: '' } }],
    ['a negative keyId', { oneTimePreKeys: [{ keyId: -1, publicKey: b64(curve()) }] }],
    ['101 one-time keys in one batch', { oneTimePreKeys: Array.from({ length: 101 }, (_, i) => ({ keyId: i, publicKey: b64(curve()) })) }],
  ])('rejects %s with 400 before auth', async (_what, extra) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(newIdentity(), extra) })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it.each(['0', '01', 'abc', '1.5', '**', '123456'])('rejects the deviceId path segment %s with 400', async (deviceId) => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: `${KEYS}/${aci}/${deviceId}` })).statusCode).toBe(400)
  })

  it('rejects a non-uuid aci and any query string with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: `${KEYS}/not-an-aci/1` })).statusCode).toBe(400)
    expect((await app.inject({ method: 'GET', url: `${COUNT}?x=1` })).statusCode).toBe(400)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_keys_routes'
  let pool: Pool
  let passwordHash: string

  beforeAll(async () => {
    await resetSchema(schema)
    pool = scratchPool(schema)
    await runMigrations(pool)
    passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
  })

  afterAll(async () => {
    await pool.end()
  })

  beforeEach(async () => {
    await pool.query('TRUNCATE registration_sessions, messages, accounts CASCADE')
  })

  /**
   * A registered account with a native 33-byte identity key (or `identityKey`
   * when given) and device 1 (rows written directly: registration itself is
   * MSGR-1.4's suite). Returns the aci, its identity and device 1's Basic credential.
   */
  async function account(identityKey?: Buffer): Promise<{ aci: string, identity: Identity, identityKey: Buffer, authorization: string }> {
    const aci = randomUUID()
    const identity = newIdentity()
    identityKey ??= identity.publicKey
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query('INSERT INTO identity_keys (aci, public_key) VALUES ($1, $2)', [aci, identityKey])
    await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 4242)', [aci, passwordHash])
    return { aci, identity, identityKey, authorization: basic(aci, 1, PASSWORD) }
  }

  /** An app whose generic limits never interfere, so a test pins only what it means to. */
  function appWith(env: NodeJS.ProcessEnv = {}): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000', BUNDLE_FETCH_PER_MIN: '100000', ...env }), {
      logStream: new LogCapture(),
      logLevel: 'warn',
      accounts: { pool, now: frozenClock() },
    })
  }

  async function keyRows(aci: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(
      `SELECT (SELECT count(*) FROM signed_prekeys WHERE aci = $1)
            + (SELECT count(*) FROM pq_last_resort_prekeys WHERE aci = $1)
            + (SELECT count(*) FROM one_time_prekeys WHERE aci = $1)
            + (SELECT count(*) FROM pq_one_time_prekeys WHERE aci = $1) AS n`,
      [aci],
    )
    return Number(rows[0]?.n ?? -1)
  }

  it('AC1: 100 callers each get a distinct one-time key; the 101st gets the signed and last-resort PQ keys and no one-time key', async () => {
    app = appWith()
    const recipient = await account()
    const body = uploadBody(recipient.identity, {}, 100)
    const put = await app.inject({ method: 'PUT', url: KEYS, payload: body, headers: { authorization: recipient.authorization } })
    expect(put.statusCode).toBe(204)
    expect(put.body).toBe('')

    const callers = []
    for (let i = 0; i < 101; i += 1) callers.push(await account())
    const served = new Set<number>()
    const uploaded = new Map((body['oneTimePreKeys'] as WireKey[]).map((k) => [k.keyId, k.publicKey]))
    for (const caller of callers.slice(0, 100)) {
      const res = await app.inject({ method: 'GET', url: `${KEYS}/${recipient.aci}/1`, headers: { authorization: caller.authorization } })
      expect(res.statusCode).toBe(200)
      const preKey = (res.json() as BundleBody).devices[0]?.preKey
      if (preKey === undefined) throw new Error(`caller ${served.size + 1} got no one-time key`)
      expect(preKey.publicKey).toBe(uploaded.get(preKey.keyId))
      served.add(preKey.keyId)
    }
    expect(served.size).toBe(100)

    const last = callers[100]
    const res = await app.inject({ method: 'GET', url: `${KEYS}/${recipient.aci}/1`, headers: { authorization: last?.authorization ?? '' } })
    expect(res.statusCode).toBe(200)
    const bundle = res.json() as BundleBody
    expect(bundle.identityKey).toBe(b64(recipient.identityKey))
    const device = bundle.devices[0]
    expect(device).toBeDefined()
    expect(device && 'preKey' in device).toBe(false)
    expect(device?.deviceId).toBe(1)
    expect(device?.registrationId).toBe(4242)
    expect(device?.signedPreKey).toEqual(body['signedPreKey'])
    // 100 PQ one-time keys were served first, so the 101st fetch falls back to the last-resort key.
    expect(device?.pqPreKey).toEqual(body['pqLastResortPreKey'])
  })

  it('AC5: GET /keys/count reports 7 after 3 of 10 one-time keys were served', async () => {
    app = appWith()
    const recipient = await account()
    const caller = await account()
    const put = await app.inject({
      method: 'PUT',
      url: KEYS,
      payload: uploadBody(recipient.identity, { pqOneTimePreKeys: [signedKey(recipient.identity, 1, kyber())] }, 10),
      headers: { authorization: recipient.authorization },
    })
    expect(put.statusCode).toBe(204)
    for (let i = 0; i < 3; i += 1) {
      const res = await app.inject({ method: 'GET', url: `${KEYS}/${recipient.aci}/1`, headers: { authorization: caller.authorization } })
      expect(res.statusCode).toBe(200)
    }
    const count = await app.inject({ method: 'GET', url: COUNT, headers: { authorization: recipient.authorization } })
    expect(count.statusCode).toBe(200)
    // The single PQ one-time key went to the first fetch; the pools are counted apart.
    expect(count.json()).toEqual({ oneTime: 7, pqOneTime: 0 })
  })

  it('AC3: an identity key that differs from the registered one is 409 and stores nothing', async () => {
    app = appWith()
    const { aci, authorization } = await account()
    const res = await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(newIdentity(), {}, 5), headers: { authorization } })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('IDENTITY_KEY_MISMATCH')
    expect(await keyRows(aci)).toBe(0)
  })

  it('AC4: a one-time key of the wrong byte length is 400 naming its index, and nothing is stored', async () => {
    app = appWith()
    const { aci, identity, authorization } = await account()
    const body = uploadBody(identity, {}, 5)
    const oneTime = body['oneTimePreKeys'] as WireKey[]
    oneTime[3] = { keyId: 4, publicKey: b64(randomBytes(32)) }
    const res = await app.inject({ method: 'PUT', url: KEYS, payload: body, headers: { authorization } })
    expect(res.statusCode).toBe(400)
    const error = (res.json() as ErrorBody).error
    expect(error.code).toBe('VALIDATION_FAILED')
    expect(error.message).toContain('oneTimePreKeys[3]')
    expect(error.message).not.toContain(oneTime[3]?.publicKey)
    expect(await keyRows(aci)).toBe(0)
  })

  it.each([
    ['identityKey', (id: Identity) => ({ identityKey: b64(id.publicKey.subarray(0, 32)) }), 'identityKey'],
    ['a curve-length pqLastResortPreKey', (id: Identity) => ({ pqLastResortPreKey: signedKey(id, 1, curve()) }), 'pqLastResortPreKey.publicKey'],
    ['a short PQ one-time key', (id: Identity) => ({ pqOneTimePreKeys: [signedKey(id, 1, kyber()), signedKey(id, 2, kyber().subarray(1))] }), 'pqOneTimePreKeys[1].publicKey'],
    ['a repeated keyId', () => ({ oneTimePreKeys: [{ keyId: 7, publicKey: b64(curve()) }, { keyId: 7, publicKey: b64(curve()) }] }), 'oneTimePreKeys[1].keyId'],
    // MSGR-1.10: Kyber keys travel raw; libsignal's serialized form (0x08 first, 1569 bytes) is refused by name.
    ['a Kyber key still carrying its type byte', (id: Identity) => ({ pqLastResortPreKey: signedKey(id, 1, Buffer.concat([Buffer.from([KYBER_KEY_TYPE]), kyber()])) }), "pqLastResortPreKey.publicKey must be the raw 1568-byte Kyber-1024 key without libsignal's 0x08 type byte"],
    ['a signed prekey of a foreign key type', (id: Identity) => ({ signedPreKey: signedKey(id, 1, Buffer.concat([Buffer.from([0x08]), curve().subarray(1)])) }), 'signedPreKey.publicKey must start with the Curve25519 key type byte 0x05'],
  ])('rejects %s with a 400 naming the field, storing nothing', async (_what, extra, field) => {
    app = appWith()
    const { aci, identity, authorization } = await account()
    const res = await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(identity, extra(identity)), headers: { authorization } })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.message).toContain(field)
    expect(await keyRows(aci)).toBe(0)
  })

  it('MSGR-1.10 AC1: the retained native vectors are accepted and round-trip byte for byte through count and fetch', async () => {
    app = appWith()
    const { body } = loadRetainedPrekeyVectors()
    // The wire carries the raw Kyber key: 1568 bytes, libsignal's 0x08 type byte stripped.
    expect(Buffer.from(body.pqLastResortPreKey.publicKey, 'base64')).toHaveLength(KYBER_RAW_KEY_BYTES)
    expect(KYBER_PUBLIC_KEY_BYTES).toBe(KYBER_RAW_KEY_BYTES)
    const recipient = await account(Buffer.from(body.identityKey, 'base64'))
    const caller = await account()
    const put = await app.inject({ method: 'PUT', url: KEYS, payload: body, headers: { authorization: recipient.authorization } })
    expect(put.statusCode).toBe(204)

    const count = await app.inject({ method: 'GET', url: COUNT, headers: { authorization: recipient.authorization } })
    expect(count.json()).toEqual({ oneTime: body.oneTimePreKeys.length, pqOneTime: body.pqOneTimePreKeys.length })

    const res = await app.inject({ method: 'GET', url: `${KEYS}/${recipient.aci}/1`, headers: { authorization: caller.authorization } })
    expect(res.statusCode).toBe(200)
    const bundle = res.json() as BundleBody
    expect(bundle.identityKey).toBe(body.identityKey)
    const device = bundle.devices[0]
    expect(device?.signedPreKey).toEqual(body.signedPreKey)
    expect(body.oneTimePreKeys).toContainEqual(device?.preKey)
    expect(body.pqOneTimePreKeys).toContainEqual(device?.pqPreKey)
    const after = await app.inject({ method: 'GET', url: COUNT, headers: { authorization: recipient.authorization } })
    expect(after.json()).toEqual({ oneTime: body.oneTimePreKeys.length - 1, pqOneTime: body.pqOneTimePreKeys.length - 1 })
  })

  it('refuses a batch that would take the one-time pool past 100 with 409', async () => {
    app = appWith()
    const { aci, identity, authorization } = await account()
    const first = await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(identity, {}, 60), headers: { authorization } })
    expect(first.statusCode).toBe(204)
    const more = uploadBody(identity, {
      oneTimePreKeys: Array.from({ length: 41 }, (_, i) => ({ keyId: 1000 + i, publicKey: b64(curve()) })),
      pqOneTimePreKeys: [],
    })
    const res = await app.inject({ method: 'PUT', url: KEYS, payload: more, headers: { authorization } })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('PREKEY_POOL_FULL')
    const count = await app.inject({ method: 'GET', url: COUNT, headers: { authorization } })
    expect(count.json()).toEqual({ oneTime: 60, pqOneTime: 60 })
    expect(await keyRows(aci)).toBe(122)
  })

  it("is 404 for an unknown account, an unknown device and a device without keys; '*' lists every device with keys", async () => {
    app = appWith()
    const recipient = await account()
    const caller = await account()
    const get = (url: string) => app?.inject({ method: 'GET', url, headers: { authorization: caller.authorization } })

    // Registered, but no keys uploaded yet.
    expect((await get(`${KEYS}/${recipient.aci}/1`))?.statusCode).toBe(404)
    expect((await get(`${KEYS}/${recipient.aci}/*`))?.statusCode).toBe(404)

    await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(recipient.identity, {}, 1), headers: { authorization: recipient.authorization } })
    const missing = await get(`${KEYS}/${randomUUID()}/1`)
    expect(missing?.statusCode).toBe(404)
    expect((missing?.json() as ErrorBody).error.code).toBe('NOT_FOUND')
    expect((await get(`${KEYS}/${recipient.aci}/2`))?.statusCode).toBe(404)

    const all = await get(`${KEYS}/${recipient.aci.toUpperCase()}/*`)
    expect(all?.statusCode).toBe(200)
    expect((all?.json() as BundleBody).devices.map((d) => d.deviceId)).toEqual([1])
  })

  it('rejects a deviceId beyond smallint with 400', async () => {
    app = appWith()
    const { aci, authorization } = await account()
    expect((await app.inject({ method: 'GET', url: `${KEYS}/${aci}/40000`, headers: { authorization } })).statusCode).toBe(400)
  })

  it('limits bundle fetches per caller more tightly than other routes: with BUNDLE_FETCH_PER_MIN=3 the 4th fetch is 429', async () => {
    app = appWith({ BUNDLE_FETCH_PER_MIN: '3' })
    const recipient = await account()
    await app.inject({ method: 'PUT', url: KEYS, payload: uploadBody(recipient.identity), headers: { authorization: recipient.authorization } })
    const caller = await account()
    const fetchAs = (authorization: string) =>
      app?.inject({ method: 'GET', url: `${KEYS}/${recipient.aci}/1`, headers: { authorization } })
    for (let i = 0; i < 3; i += 1) expect((await fetchAs(caller.authorization))?.statusCode).toBe(200)
    const limited = await fetchAs(caller.authorization)
    expect(limited?.statusCode).toBe(429)
    const body = limited?.json() as ErrorBody
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBe(20)
    expect(limited?.headers['retry-after']).toBe('20')

    // Other routes are untouched by the bundle budget, and another caller has its own.
    expect((await app.inject({ method: 'GET', url: COUNT, headers: { authorization: caller.authorization } })).statusCode).toBe(200)
    const other = await account()
    expect((await fetchAs(other.authorization))?.statusCode).toBe(200)
  })
})
