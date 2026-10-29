// MSGR-1.13-SERVER, discovery half: the four discovery names in contracts/msgr-1-13-server.yaml,
// checked against the production route schemas and driven through the real routes. The receipt-level
// pins (hashes, scenarios, publish rehearsal) live in src/profiles/profile-contract.test.ts. No pending
// ticket consumes these names yet, so the only consumer evidence is the legacy mobile-client fixture.
// The receipts label it an expectation fixture, never live coverage.
import Fastify from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyError, FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { PRIMARY_DEVICE_ID } from '../accounts/account-store.js'
import type { DeviceCheck } from '../accounts/account-store.js'
import { registerAccountRoutes } from '../accounts/routes.js'
import { installDeviceAuth } from '../auth/device-auth.js'
import type { DeviceVerifier } from '../auth/device-auth.js'
import { buildApp } from '../server/app.js'
import { MSGR_1_13, captureRouteSchemas, loadMsgr113, scenarioOf, specFromSchema } from '../testing/contract-pins.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { DiscoveryStore } from './discovery-store.js'
import { registerDiscoveryRoutes } from './routes.js'

const { ticket: TICKET, legacy: LEGACY } = MSGR_1_13
const { receipts, mutations } = loadMsgr113()
const producerSpec = (name: string) => receipts.resolved[name]?.producers.find((p) => p.key === TICKET)?.spec

/** A wire number_hash: base64 of a 32-byte value with a canonical last character. */
const HASH = Buffer.alloc(32, 7).toString('base64')
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const MATCHED_ACI = '0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4'

/** A DiscoveryStore over a pool stand-in that answers every lookup with `rows` (never a database). */
function stubDiscovery(rows: Array<Record<string, unknown>>): DiscoveryStore {
  return new DiscoveryStore({ query: async () => ({ rows }) } as unknown as Pool)
}

describe('MSGR-1.13 discovery wire facts agree with the production schemas', () => {
  it('each discovery name equals the field and wire map its route schema implies', async () => {
    const discovery = await captureRouteSchemas((scope) => registerDiscoveryRoutes(scope, {
      discovery: stubDiscovery([]), lookupsPerMin: 1, hashesPerDay: 1, numberHashPepper: 'pepper',
    }))
    const accounts = await captureRouteSchemas((scope) => registerAccountRoutes(scope, {
      accounts: { setLock: async () => undefined, clearLock: async () => undefined, setDiscoverability: async () => undefined, deleteAccount: async () => ({ kind: 'not-found' }) },
      connections: { closeAccount: () => undefined },
      objects: { deleteObject: async () => undefined },
    } as unknown as Parameters<typeof registerAccountRoutes>[1]))
    const numbers = discovery.get('POST /v1/discovery/numbers')
    expect(producerSpec('msgr-server-discovery-pepper-response-v1')).toEqual(specFromSchema(discovery.get('GET /v1/discovery/pepper')?.response?.['200']))
    expect(producerSpec('msgr-server-discovery-numbers-request-v1')).toEqual(specFromSchema(numbers?.body))
    expect(producerSpec('msgr-server-discovery-numbers-response-v1')).toEqual(specFromSchema(numbers?.response?.['200']))
    expect(producerSpec('msgr-server-discoverability-request-v1')).toEqual(specFromSchema(accounts.get('PUT /v1/accounts/discoverability')?.body))
    // Non-vacuous: the array-of-objects nesting reaches the dotted keys the contract publishes.
    expect(Object.keys(specFromSchema(numbers?.response?.['200']).wire).sort()).toEqual(['matches', 'matches.aci', 'matches.numberHash'])
  })

  it('every discovery mutation names the legacy-client fixture, the only consumer of these names', () => {
    const discoveryMutations = mutations.filter((m) => m.name.includes('discover'))
    expect(discoveryMutations.length).toBeGreaterThanOrEqual(16)
    // The legacy fixture asserts nullable: false and optional: false for every discovery name, so each
    // name's incompatible nullable and optional boundary is exercised and must break that fixture.
    for (const name of ['msgr-server-discovery-pepper-response-v1', 'msgr-server-discovery-numbers-request-v1', 'msgr-server-discovery-numbers-response-v1', 'msgr-server-discoverability-request-v1']) {
      for (const kind of ['nullable boundary', 'optional boundary']) {
        const m = discoveryMutations.find((x) => x.name === name && x.scenario.startsWith(kind))
        expect(m, `${kind} for ${name}`).toBeDefined()
        expect(m?.expectedExit, `${kind} for ${name}`).toBe(1)
        expect(scenarioOf(receipts, m?.scenario ?? '').exit, `${kind} for ${name}`).toBe(1)
      }
    }
    for (const m of discoveryMutations.filter((x) => x.expectedExit === 1)) {
      expect(scenarioOf(receipts, m.scenario).verdict.breaking_consumers, m.scenario).toEqual([LEGACY])
    }
    const unverifiable = scenarioOf(receipts, 'unverifiable wire assertion (msgr-server-discovery-pepper-response-v1')
    expect(unverifiable).toMatchObject({ exit: 2, pass: true, verdict: { error: true, breaking: false } })
  })
})

describe('MSGR-1.13 discovery request boundaries through the production routes (no database)', () => {
  // Never connects: every request below is refused, or reaches auth, before a store call.
  let idlePool: Pool
  let app: FastifyInstance | undefined

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })
  afterEach(async () => {
    await app?.close()
    app = undefined
  })
  afterAll(async () => {
    await idlePool.end()
  })

  async function send(method: 'PUT' | 'POST', url: string, payload: Record<string, unknown>): Promise<{ status: number, code: string | undefined }> {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method, url, payload })
    await app.close()
    app = undefined
    return { status: res.statusCode, code: res.statusCode === 400 ? (res.json() as { error: { code: string } }).error.code : undefined }
  }
  const lookup = (payload: Record<string, unknown>) => send('POST', '/v1/discovery/numbers', payload)
  const discoverability = (payload: Record<string, unknown>) => send('PUT', '/v1/accounts/discoverability', payload)
  const refused = { status: 400, code: 'VALIDATION_FAILED' }

  it('valid bodies clear validation and meet the one fixed 401 without credentials', async () => {
    expect((await lookup({ hashes: [HASH] })).status).toBe(401)
    expect((await discoverability({ byNumber: true })).status).toBe(401)
    expect((await discoverability({ byNumber: false })).status).toBe(401)
  })

  it.each([
    ['absent', {}],
    ['null', { hashes: null }],
    ['renamed', { numberHashes: [HASH] }],
    ['a null item', { hashes: [null] }],
  ])('POST /v1/discovery/numbers hashes %s is a 400 VALIDATION_FAILED', async (_what, payload) => {
    expect(await lookup(payload)).toEqual(refused)
  })

  it.each([
    ['absent', {}],
    ['null', { byNumber: null }],
    ['renamed', { by_number: false }],
    ['the string "false" (no coercion, never a silent opt-in)', { byNumber: 'false' }],
    ['0', { byNumber: 0 }],
  ])('PUT /v1/accounts/discoverability byNumber %s is a 400 VALIDATION_FAILED', async (_what, payload) => {
    expect(await discoverability(payload)).toEqual(refused)
  })
})

describe('MSGR-1.13 discovery response shapes (stub store, no database)', () => {
  const PASSWORD = 'device-password-0123456789abcdef'
  const authorization = `Basic ${Buffer.from(`${ACI}.${PRIMARY_DEVICE_ID}:${PASSWORD}`).toString('base64')}`
  let app: FastifyInstance | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  const verifier: DeviceVerifier = {
    async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
      return aci === ACI && deviceId === PRIMARY_DEVICE_ID && password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
    },
    async touchLastSeen(): Promise<boolean> {
      return true
    },
  }

  /** The discovery routes over a stub store with buildApp's strict ajv and error envelope. */
  function harness(rows: Array<Record<string, unknown>>): FastifyInstance {
    const built = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false, coerceTypes: false, useDefaults: false } } })
    built.setErrorHandler((error: FastifyError, request, reply) => {
      const status = error.validation === undefined ? 500 : 400
      return reply.status(status).send({ error: { code: status === 400 ? 'VALIDATION_FAILED' : 'INTERNAL', message: error.message, requestId: request.id } })
    })
    void built.register(async (scope) => {
      installDeviceAuth(scope, verifier)
      registerDiscoveryRoutes(scope, { discovery: stubDiscovery(rows), lookupsPerMin: 100, hashesPerDay: 100_000, numberHashPepper: 'contract-test-pepper' })
    })
    return built
  }

  it('GET pepper 200 carries exactly pepper, base64 of the HMAC key, and is never cached', async () => {
    app = harness([])
    const res = await app.inject({ method: 'GET', url: '/v1/discovery/pepper', headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const body = res.json() as { pepper: string }
    expect(Object.keys(body)).toEqual(['pepper'])
    expect(Buffer.from(body.pepper, 'base64').toString('utf8')).toBe('contract-test-pepper')
  })

  it('POST numbers 200 carries exactly matches, each exactly {numberHash, aci}, echoing the hash sent', async () => {
    // A row with an extra column: the strict response schema must not let it reach the wire.
    app = harness([{ number_hash: Buffer.from(HASH, 'base64'), aci: MATCHED_ACI, discoverable_by_number: true }])
    const res = await app.inject({ method: 'POST', url: '/v1/discovery/numbers', payload: { hashes: [HASH] }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as { matches: Array<Record<string, unknown>> }
    expect(Object.keys(body)).toEqual(['matches'])
    expect(body.matches).toEqual([{ numberHash: HASH, aci: MATCHED_ACI }])
    expect(Object.keys(body.matches[0] ?? {}).sort()).toEqual(['aci', 'numberHash'])
  })

  it('POST numbers with no discoverable match is 200 with an empty matches array, never an absent field', async () => {
    app = harness([])
    const res = await app.inject({ method: 'POST', url: '/v1/discovery/numbers', payload: { hashes: [HASH] }, headers: { authorization } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ matches: [] })
  })
})
