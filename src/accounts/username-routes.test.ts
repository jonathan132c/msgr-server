import { createHash, randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance, InjectOptions } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { canonicalUsername, usernameHash } from '../crypto/username-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'

const DB_SUITE = 'username routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const RESERVE = '/v1/accounts/username/reserve'
const CONFIRM = '/v1/accounts/username/confirm'
const USERNAME = '/v1/accounts/username'
const PASSWORD = 'device-password-0123456789abcdef'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

interface ReserveBody {
  username: string
  reservationToken: string
}

/** What a client sends to look a username up: hex(sha256(canonical)), per MSGR-3.9's UsernameClient. */
function lookupPath(username: string): string {
  return `${USERNAME}/${createHash('sha256').update(username).digest('hex')}`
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

describe('username routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool
  const hash = 'a'.repeat(64)

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers all four routes behind device auth when accounts deps are given', async () => {
    app = withIdlePool()
    const routes: Array<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
      { method: 'PUT', url: RESERVE, payload: { nickname: 'rowan' } },
      { method: 'PUT', url: CONFIRM, payload: { reservationToken: 'tok' } },
      { method: 'DELETE', url: USERNAME },
      { method: 'GET', url: `${USERNAME}/${hash}` },
    ]
    for (const route of routes) expect((await app.inject(route)).statusCode, `${route.method} ${route.url}`).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: `${USERNAME}/${hash}` })).statusCode).toBe(404)
  })

  it.each([
    ['an unknown reserve key', RESERVE, { nickname: 'rowan', extra: true }],
    ['a missing nickname', RESERVE, {}],
    ['a non-string nickname', RESERVE, { nickname: 42 }],
    ['an unknown confirm key', CONFIRM, { reservationToken: 'tok', extra: true }],
    ['an empty reservationToken', CONFIRM, { reservationToken: '' }],
  ])('rejects %s with 400 before auth', async (_what, url, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it.each(['A'.repeat(64), 'a'.repeat(63), 'a'.repeat(65), 'g'.repeat(64), 'rowan.42'])(
    'rejects the lookup segment %s (not 64 lowercase hex) with 400',
    async (segment) => {
      app = withIdlePool()
      expect((await app.inject({ method: 'GET', url: `${USERNAME}/${segment}` })).statusCode).toBe(400)
    },
  )
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_username_routes'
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

  /** A registered account with device 1 (rows written directly). Returns its aci and Basic credential. */
  async function account(): Promise<{ aci: string, authorization: string }> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 4242)', [aci, passwordHash])
    return { aci, authorization: basic(aci, 1, PASSWORD) }
  }

  /** An app whose generic limit never interferes, so a test pins only what it means to. */
  function appWith(env: NodeJS.ProcessEnv = {}, logStream = new LogCapture(), logLevel = 'warn'): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000', ...env }), {
      logStream,
      logLevel,
      accounts: { pool, now: frozenClock() },
    })
  }

  async function reserve(authorization: string, nickname: string) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'PUT', url: RESERVE, payload: { nickname }, headers: { authorization } })
  }

  async function confirm(authorization: string, reservationToken: string) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'PUT', url: CONFIRM, payload: { reservationToken }, headers: { authorization } })
  }

  async function lookup(authorization: string, username: string) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'GET', url: lookupPath(username), headers: { authorization } })
  }

  async function usernameOf(aci: string): Promise<string | null> {
    const { rows } = await pool.query<{ username: string | null }>('SELECT username FROM accounts WHERE aci = $1', [aci])
    return rows[0]?.username ?? null
  }

  async function holder(nickname: string, discriminator: number): Promise<void> {
    const username = canonicalUsername(nickname, discriminator)
    await pool.query('INSERT INTO accounts (aci, number_hash, username, username_hash) VALUES ($1, $2, $3, $4)', [
      randomUUID(),
      randomBytes(32),
      username,
      usernameHash(username),
    ])
  }

  it('AC1: rowan reserved and confirmed is rowan.NN (01-99), and GET by sha256("rowan.NN") returns the aci', async () => {
    app = appWith()
    const owner = await account()
    const caller = await account()
    const res = await reserve(owner.authorization, 'rowan')
    expect(res.statusCode).toBe(200)
    const body = res.json() as ReserveBody
    expect(body.username).toMatch(/^rowan\.(0[1-9]|[1-9]\d)$/)
    expect(typeof body.reservationToken).toBe('string')

    const confirmed = await confirm(owner.authorization, body.reservationToken)
    expect(confirmed.statusCode).toBe(204)
    expect(confirmed.body).toBe('')
    expect(await usernameOf(owner.aci)).toBe(body.username)

    const found = await lookup(caller.authorization, body.username)
    expect(found.statusCode).toBe(200)
    expect(found.json()).toEqual({ aci: owner.aci })
  })

  it('AC1: a mixed-case nickname is case-folded before it is reserved', async () => {
    app = appWith()
    const owner = await account()
    expect((await reserve(owner.authorization, 'RoWaN')).json<ReserveBody>().username).toMatch(/^rowan\.\d\d$/)
  })

  it('AC2: a reservation token older than 5 minutes confirms 410 and the username is unchanged', async () => {
    app = appWith()
    const owner = await account()
    const { reservationToken } = (await reserve(owner.authorization, 'rowan')).json<ReserveBody>()
    // Comparisons run on the database clock, so age the row rather than the test.
    await pool.query(
      "UPDATE username_reservations SET created_at = now() - interval '5 minutes 1 second', expires_at = now() - interval '1 second' WHERE aci = $1",
      [owner.aci],
    )
    const res = await confirm(owner.authorization, reservationToken)
    expect(res.statusCode).toBe(410)
    expect(res.json<ErrorBody>().error.code).toBe('RESERVATION_EXPIRED')
    expect(await usernameOf(owner.aci)).toBeNull()
  })

  it('AC2: an unknown token gets the same 410 as an expired one (no oracle)', async () => {
    app = appWith()
    const owner = await account()
    const res = await confirm(owner.authorization, 'never-issued')
    expect(res.statusCode).toBe(410)
    expect(res.json<ErrorBody>().error.code).toBe('RESERVATION_EXPIRED')
  })

  it('AC3: two accounts reserving rowan receive different discriminators', async () => {
    app = appWith()
    const [a, b] = await Promise.all([account(), account()])
    const [first, second] = await Promise.all([reserve(a.authorization, 'rowan'), reserve(b.authorization, 'rowan')])
    expect(first.statusCode).toBe(200)
    expect(second.statusCode).toBe(200)
    expect(first.json<ReserveBody>().username).not.toBe(second.json<ReserveBody>().username)
  })

  it('AC4: nickname Admin is 422 (it folds to the reserved admin)', async () => {
    app = appWith()
    const owner = await account()
    const res = await reserve(owner.authorization, 'Admin')
    expect(res.statusCode).toBe(422)
    const body = res.json<ErrorBody>()
    expect(body.error.code).toBe('NICKNAME_RESERVED')
    expect(body.error.message).not.toContain('dmin')
    expect(await pool.query('SELECT 1 FROM username_reservations')).toHaveProperty('rowCount', 0)
  })

  it.each(['ab', '9bad', 'a'.repeat(33), 'row.an', ''])('AC4: the invalid nickname %j is 422', async (nickname) => {
    app = appWith()
    const owner = await account()
    const res = await reserve(owner.authorization, nickname)
    expect(res.statusCode).toBe(422)
    expect(res.json<ErrorBody>().error.code).toBe('INVALID_NICKNAME')
  })

  it('AC5: a deleted username looks up 404 and its discriminator goes to a later reservation', async () => {
    app = appWith()
    const owner = await account()
    const caller = await account()
    const { username, reservationToken } = (await reserve(owner.authorization, 'rowan')).json<ReserveBody>()
    expect((await confirm(owner.authorization, reservationToken)).statusCode).toBe(204)
    // Hold every other slot, so the freed one is the only possible answer.
    const freed = Number(username.slice('rowan.'.length))
    for (let d = 1; d <= 99; d += 1) if (d !== freed) await holder('rowan', d)

    const deleted = await app.inject({ method: 'DELETE', url: USERNAME, headers: { authorization: owner.authorization } })
    expect(deleted.statusCode).toBe(204)
    const gone = await lookup(caller.authorization, username)
    expect(gone.statusCode).toBe(404)
    expect(gone.json<ErrorBody>().error.code).toBe('NOT_FOUND')

    const later = await reserve(caller.authorization, 'rowan')
    expect(later.statusCode).toBe(200)
    expect(later.json<ReserveBody>().username).toBe(username)
  })

  it('answers 409 when every discriminator for the nickname is taken', async () => {
    app = appWith()
    for (let d = 1; d <= 99; d += 1) await holder('rowan', d)
    const res = await reserve((await account()).authorization, 'rowan')
    expect(res.statusCode).toBe(409)
    expect(res.json<ErrorBody>().error.code).toBe('DISCRIMINATORS_EXHAUSTED')
  })

  it('a never-assigned hash is the same 404 as a deleted one', async () => {
    app = appWith()
    const res = await lookup((await account()).authorization, 'nobody.01')
    expect(res.statusCode).toBe(404)
    expect(res.json<ErrorBody>().error.code).toBe('NOT_FOUND')
  })

  it('limits lookups to USERNAME_LOOKUP_PER_MIN (30) per caller: the 31st in a minute is 429', async () => {
    app = appWith({ USERNAME_LOOKUP_PER_MIN: '30' })
    const caller = await account()
    for (let i = 0; i < 30; i += 1) expect((await lookup(caller.authorization, `n${i}x.01`)).statusCode, `lookup ${i + 1}`).toBe(404)
    const limited = await lookup(caller.authorization, 'last.01')
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
    expect(limited.json<ErrorBody>().retryAfter).toBeGreaterThanOrEqual(1)
    // Per caller: another account still has its own budget.
    expect((await lookup((await account()).authorization, 'last.01')).statusCode).toBe(404)
  })

  it('never logs the reserved nickname, the reservation token or a looked-up name', async () => {
    const capture = new LogCapture()
    app = appWith({}, capture, 'info')
    const owner = await account()
    const res = await reserve(owner.authorization, 'zephyrine')
    const { username, reservationToken } = res.json<ReserveBody>()
    await confirm(owner.authorization, reservationToken)
    await lookup(owner.authorization, username)
    // onResponse logging can trail inject(): wait for all three completion lines.
    for (let n = 1; n <= 3; n += 1) {
      await capture.waitFor(`request ${n} completed`, () => capture.lines().filter((l) => l['msg'] === 'request completed').length >= n)
    }
    const all = capture.raw.join('\n')
    expect(all).not.toContain('zephyrine')
    expect(all).not.toContain(reservationToken)
  })
})
