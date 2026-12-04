// MSGR-31.1-SERVER: GET /v1/config through buildApp's real wiring. The pool
// answers ONLY the two device-auth statements and records anything else (the
// src/compat/http-gate.test.ts pattern), so the suite needs no database and
// "the route makes no database query" is an assertion, not a reading of the code.
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE } from '../auth/device-auth.js'
import { hashCode } from '../crypto/code-hash.js'
import { buildApp } from '../server/app.js'
import { TEST_ENV, testConfig } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'

const CONFIG = '/v1/config'
const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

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

let passwordHash: string
let pool: AuthOnlyPool
const apps: FastifyInstance[] = []

beforeAll(async () => {
  passwordHash = await hashCode(PASSWORD, Number(TEST_ENV['ARGON2_MEMORY_KIB']))
})

afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

function appWith(env: NodeJS.ProcessEnv): FastifyInstance {
  pool = new AuthOnlyPool(passwordHash)
  const app = buildApp(testConfig({ ...env, RATE_LIMIT_PER_MIN: '100000' }), {
    logStream: new LogCapture(),
    accounts: { pool: pool as unknown as Pool },
  })
  apps.push(app)
  return app
}

describe('GET /v1/config (MSGR-31.1-SERVER)', () => {
  it.each([
    ['true', { MSGR_MEDIA_HD_DEFAULT: 'true' }, true],
    ['false', { MSGR_MEDIA_HD_DEFAULT: 'false' }, false],
    ['unset', {}, false],
  ])('serves hdDefault from MSGR_MEDIA_HD_DEFAULT=%s with Cache-Control: no-store and no store access', async (_what, env, expected) => {
    const app = appWith(env)
    const res = await app.inject({ method: 'GET', url: CONFIG, headers: { authorization: basic(ACI, 1, PASSWORD) } })
    expect(res.statusCode).toBe(200)
    // Exact equality: nothing about the account rides along.
    expect(res.json()).toEqual({ media: { hdDefault: expected } })
    expect(res.headers['cache-control']).toBe('no-store')
    expect(pool.storeAccess).toEqual([])
  })

  it.each([
    ['no credential', undefined],
    ['a malformed credential', 'Basic not-base64-and-no-colon'],
    ['a non-Basic scheme', 'Bearer abc.def'],
    ['a wrong password', basic(ACI, 1, 'wrong-password')],
  ])('answers the fixed 401 with no config body for %s', async (_what, authorization) => {
    const app = appWith({ MSGR_MEDIA_HD_DEFAULT: 'true' })
    const res = await app.inject({ method: 'GET', url: CONFIG, headers: authorization === undefined ? {} : { authorization } })
    expect(res.statusCode).toBe(401)
    expect(res.json()).toMatchObject({ error: { code: UNAUTHORIZED_CODE, message: UNAUTHORIZED_MESSAGE } })
    expect(res.body).not.toContain('media')
    expect(res.body).not.toContain('hdDefault')
  })

  it('rejects any query string with 400', async () => {
    const app = appWith({})
    const res = await app.inject({ method: 'GET', url: `${CONFIG}?hd=1`, headers: { authorization: basic(ACI, 1, PASSWORD) } })
    expect(res.statusCode).toBe(400)
  })

  it('is not registered on the healthz-only app', async () => {
    const app = buildApp(testConfig({ MSGR_MEDIA_HD_DEFAULT: 'true' }), { logStream: new LogCapture() })
    apps.push(app)
    expect((await app.inject({ method: 'GET', url: CONFIG })).statusCode).toBe(404)
  })
})
