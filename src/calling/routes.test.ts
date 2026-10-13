import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import {
  TEST_ENV,
  TEST_TURN_SECRET,
  announceDbSkip,
  resetSchema,
  scratchPool,
  testConfig,
  testDbUrl,
  testTurnEnv,
} from '../testing/fixtures.js'
import { verifyTurnCredential } from './turn.js'

// MSGR-8.1-SERVER: GET /v1/calling/turn through buildApp's real wiring.
const DB_SUITE = 'calling routes: GET /v1/calling/turn (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const TURN = '/v1/calling/turn'
const PASSWORD = 'device-password-0123456789abcdef'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface CredentialBody {
  username: string
  password: string
  uris: string[]
  ttl: number
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('GET /v1/calling/turn: wiring, auth and schema before any database work (no database)', () => {
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('registers the route behind device auth, with or without TURN configured', async () => {
    for (const env of [testTurnEnv(), {}]) {
      app = buildApp(testConfig(env), { logStream: new LogCapture(), accounts: { pool: idlePool } })
      const res = await app.inject({ method: 'GET', url: TURN })
      expect(res.statusCode).toBe(401)
      await app.close()
      app = undefined
    }
  })

  it('does not register it on the healthz-only app', async () => {
    app = buildApp(testConfig(testTurnEnv()), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: TURN })).statusCode).toBe(404)
  })

  it('rejects any query string with 400 (a client cannot pick the username)', async () => {
    app = buildApp(testConfig(testTurnEnv()), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'GET', url: `${TURN}?username=someone` })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_calling_routes'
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

  async function account(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 1)',
      [aci, passwordHash],
    )
    return aci
  }

  it('issues a one-hour credential naming the authenticated aci, with the plain and TLS URIs, that the secret verifies', async () => {
    const aci = await account()
    const t = 1_700_000_000_000
    const capture = new LogCapture()
    app = buildApp(testConfig({ ...testTurnEnv(), RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      accounts: { pool, now: () => t },
    })
    const res = await app.inject({ method: 'GET', url: TURN, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res.statusCode).toBe(200)
    const body = res.json() as CredentialBody
    expect(Object.keys(body).sort()).toEqual(['password', 'ttl', 'uris', 'username'])
    expect(body.username).toBe(`${1_700_000_000 + 3600}:${aci}`)
    expect(body.ttl).toBe(3600)
    expect(body.uris.some((uri) => uri.startsWith('turn:'))).toBe(true)
    expect(body.uris.some((uri) => uri.startsWith('turns:'))).toBe(true)
    expect(verifyTurnCredential({ secret: TEST_TURN_SECRET, username: body.username, password: body.password, nowMs: t })).toBe(true)
    await app.close()
    app = undefined
    // Neither the credential nor the secret reaches a log line.
    expect(capture.raw.join('\n')).not.toContain(body.password)
    expect(capture.raw.join('\n')).not.toContain(TEST_TURN_SECRET)
  })

  it('answers 503 UNAVAILABLE, never an empty credential, when TURN_* is unset', async () => {
    const aci = await account()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool } })
    const res = await app.inject({ method: 'GET', url: TURN, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res.statusCode).toBe(503)
    expect((res.json() as ErrorBody).error).toMatchObject({ code: 'UNAVAILABLE', message: 'TURN is not configured' })
  })

  it('refuses a wrong device password with 401 before issuing anything', async () => {
    const aci = await account()
    app = buildApp(testConfig({ ...testTurnEnv(), RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool } })
    const res = await app.inject({ method: 'GET', url: TURN, headers: { authorization: basic(aci, 1, 'wrong-password') } })
    expect(res.statusCode).toBe(401)
    expect(res.body).not.toContain('password')
  })
})
