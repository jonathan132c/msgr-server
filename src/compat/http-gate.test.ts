// MSGR-1.11-SERVER: every authenticated HTTP delivery path (send, pull, ack and
// group send) enforces the compatibility decision through the production
// buildApp wiring. The pool answers ONLY the two device-auth statements and
// records anything else, so "refused before delivery/submission" is observable
// without a database: a refused request leaves the record empty, while a
// served request provably reaches the mailbox store. Assertions use the wire
// literals, so they went red before the gate existed (the store was reached).
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { buildApp } from '../server/app.js'
import { compatVectorEnv, expectedBody, loadCompatVectors } from '../testing/compat-vectors.js'
import { TEST_ENV, testConfig } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'

const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const OTHER = '0d4e5f60-7182-4394-a5b6-c7d8e9f0a1b2'
const GUID = '0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a'
const CONTENT = Buffer.from('opaque-ciphertext-bytes-0123456789').toString('base64')
const vectors = loadCompatVectors()

/** Answers device auth (one device, PASSWORD) and records every other statement or connection, failing it. */
class AuthOnlyPool {
  readonly storeAccess: string[] = []
  constructor(private readonly passwordHash: string) {}

  async query(sql: string): Promise<{ rows: unknown[], rowCount: number }> {
    if (sql.startsWith('SELECT password_hash FROM devices')) return { rows: [{ password_hash: this.passwordHash }], rowCount: 1 }
    if (sql.startsWith('UPDATE devices SET last_seen_at')) return { rows: [], rowCount: 0 }
    this.storeAccess.push(sql.trim().split('\n')[0] ?? sql)
    throw new Error('store reached past device auth')
  }

  async connect(): Promise<never> {
    this.storeAccess.push('connect')
    throw new Error('store reached past device auth')
  }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** The four HTTP delivery paths, each with a schema-valid request. */
const ROUTES = [
  { name: 'PUT /v1/messages/:aci (send)', method: 'PUT', url: `/v1/messages/${OTHER}`,
    payload: { timestamp: 1_700_000_000_123, messages: [{ destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: CONTENT }] } },
  { name: 'GET /v1/messages (pull)', method: 'GET', url: '/v1/messages' },
  { name: 'DELETE /v1/messages/:guid (ack)', method: 'DELETE', url: `/v1/messages/${GUID}` },
  { name: 'PUT /v1/groups/:id/messages (group send)', method: 'PUT', url: `/v1/groups/${OTHER}/messages`,
    payload: { timestamp: 1_700_000_000_123, messages: [{ destinationAci: ACI, destinationDeviceId: 1, destinationRegistrationId: 1, type: 'ciphertext', content: CONTENT }] } },
] as const

let passwordHash: string
const apps: FastifyInstance[] = []
let pool: AuthOnlyPool
let capture: LogCapture

beforeAll(async () => {
  passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

function appWith(env: NodeJS.ProcessEnv = compatVectorEnv()): FastifyInstance {
  pool = new AuthOnlyPool(passwordHash)
  capture = new LogCapture()
  const app = buildApp(testConfig({ ...env, RATE_LIMIT_PER_MIN: '100000' }), { logStream: capture, accounts: { pool: pool as unknown as Pool } })
  apps.push(app)
  return app
}

async function send(target: FastifyInstance, route: (typeof ROUTES)[number], headers: Record<string, string>, authorization = basic(ACI, 1, PASSWORD)) {
  return target.inject({
    method: route.method,
    url: route.url,
    headers: { ...headers, authorization },
    ...('payload' in route ? { payload: route.payload } : {}),
  })
}

describe('HTTP delivery paths: compatibility decided after auth, before any store access (production buildApp, no database)', () => {
  it.each(ROUTES)('$name: a compatible declared version reaches the mailbox store', async (route) => {
    const target = appWith()
    const res = await send(target, route, vectors.requests['compatible']?.headers ?? {})
    // The store answered with the pool's refusal (500), which is the proof it was reached.
    expect(res.statusCode).toBe(500)
    expect(pool.storeAccess.length).toBeGreaterThan(0)
  })

  it.each(ROUTES)('$name: a legacy mobile client (no header) keeps today\'s behavior and reaches the store', async (route) => {
    const target = appWith()
    await send(target, route, {})
    expect(pool.storeAccess.length).toBeGreaterThan(0)
  })

  it.each(ROUTES)('$name: below-min and above-max are the retained 426, with no store access', async (route) => {
    for (const name of ['belowMin', 'aboveMax']) {
      const target = appWith()
      const res = await send(target, route, vectors.requests[name]?.headers ?? {})
      expect(res.statusCode, name).toBe(426)
      const requestId = (res.json() as { error: { requestId: string } }).error.requestId
      expect(res.body, name).toBe(JSON.stringify(expectedBody(vectors.responses.incompatible, requestId)))
      expect(res.headers['content-type'], name).toMatch(/^application\/json/)
      expect(pool.storeAccess, name).toEqual([])
    }
  })

  it.each(ROUTES)('$name: a malformed x-msgr-protocol or x-msgr-client is the retained 400, with no store access', async (route) => {
    for (const name of ['malformedProtocol', 'malformedClient'] as const) {
      const target = appWith()
      const res = await send(target, route, vectors.requests[name]?.headers ?? {})
      expect(res.statusCode, name).toBe(400)
      const requestId = (res.json() as { error: { requestId: string } }).error.requestId
      expect(res.body, name).toBe(JSON.stringify(expectedBody(vectors.responses[name], requestId)))
      expect(pool.storeAccess, name).toEqual([])
    }
  })

  it('a wrong or missing credential with an incompatible version is the one fixed 401, never the policy body', async () => {
    const target = appWith()
    for (const authorization of [basic(ACI, 1, 'wrong-password'), 'Basic AAAA']) {
      const res = await send(target, ROUTES[0], { 'x-msgr-protocol': '0' }, authorization)
      expect(res.statusCode).toBe(401)
      const requestId = (res.json() as { error: { requestId: string } }).error.requestId
      expect(res.body).toBe(JSON.stringify(expectedBody(vectors.responses.unauthenticated, requestId)))
    }
    expect(pool.storeAccess).toEqual([])
  })

  it('a version the default policy refuses is refused with a null updateUrl when none is configured', async () => {
    const target = appWith({})
    const res = await send(target, ROUTES[1], { 'x-msgr-protocol': '2' })
    expect(res.statusCode).toBe(426)
    expect(res.json()).toMatchObject({ compat: { acceptedMin: 1, acceptedMax: 1, updateUrl: null } })
  })

  it('a raised floor refuses a legacy client too: dropping the header is no downgrade', async () => {
    const target = appWith({ MSGR_COMPAT_MIN_PROTOCOL: '2', MSGR_COMPAT_MAX_PROTOCOL: '3' })
    const res = await send(target, ROUTES[0], {})
    expect(res.statusCode).toBe(426)
    expect(res.json()).toMatchObject({ error: { code: 'PROTOCOL_INCOMPATIBLE' }, compat: { acceptedMin: 2, acceptedMax: 3 } })
    expect(pool.storeAccess).toEqual([])
  })

  it('request-supplied update destinations are ignored: the 426 carries only the configured URL', async () => {
    const target = appWith()
    const res = await send(target, ROUTES[1], { 'x-msgr-protocol': '0', 'x-msgr-update-url': 'https://evil.example/x', 'x-msgr-client': 'evil.example/1' })
    expect(res.statusCode).toBe(426)
    expect((res.json() as { compat: { updateUrl: string } }).compat.updateUrl).toBe(vectors.policy.updateUrl)
    expect(res.body).not.toContain('evil.example')
  })

  it('logs no credential, compatibility header value, update URL or ciphertext', async () => {
    const target = appWith()
    await send(target, ROUTES[0], { 'x-msgr-protocol': '0', 'x-msgr-client': 'leak-canary-client/1.0' })
    await send(target, ROUTES[0], { 'x-msgr-protocol': '1', 'x-msgr-client': 'leak-canary-client/1.0' })
    await capture.waitFor('the 426 access line', (line) => (line['res'] as { statusCode?: number } | undefined)?.statusCode === 426)
    await capture.waitFor('the 500 access line', (line) => (line['res'] as { statusCode?: number } | undefined)?.statusCode === 500)
    const logs = capture.raw.join('\n')
    for (const secret of [PASSWORD, basic(ACI, 1, PASSWORD), 'leak-canary-client', vectors.policy.updateUrl, CONTENT]) {
      expect(logs).not.toContain(secret)
    }
  })
})
