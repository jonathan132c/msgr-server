import { randomBytes, randomUUID } from 'node:crypto'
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

const DB_SUITE = 'username link routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const LINK = '/v1/accounts/username/link'
const PASSWORD = 'device-password-0123456789abcdef'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock that only moves when the test says so, so "inside one minute" holds by construction. */
function manualClock(): { now: () => number, advance: (ms: number) => void } {
  let t = Date.now()
  return { now: () => t, advance: (ms) => { t += ms } }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('username link routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool
  const linkId = 'a'.repeat(32)

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(env: NodeJS.ProcessEnv = {}): FastifyInstance {
    return buildApp(testConfig(env), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers mint and revoke behind device auth', async () => {
    app = withIdlePool()
    const routes: Array<Pick<InjectOptions, 'method' | 'url' | 'payload'>> = [
      { method: 'POST', url: LINK, payload: { usernameCiphertext: 'Y2lwaGVy' } },
      { method: 'DELETE', url: LINK },
    ]
    for (const route of routes) expect((await app.inject(route)).statusCode, `${route.method} ${route.url}`).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: `${LINK}/${linkId}` })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: LINK, payload: { usernameCiphertext: 'Y2lwaGVy' } })).statusCode).toBe(404)
  })

  it.each([
    ['an unknown key', { usernameCiphertext: 'Y2lwaGVy', extra: true }],
    ['a missing usernameCiphertext', {}],
    ['a non-string usernameCiphertext', { usernameCiphertext: 42 }],
    ['standard base64 with padding', { usernameCiphertext: 'Y2lwaGVyIQ==' }],
    ['base64 using + and /', { usernameCiphertext: 'ab+/cd' }],
    ['more than 128 bytes of base64url', { usernameCiphertext: 'A'.repeat(172) }],
    ['an empty usernameCiphertext', { usernameCiphertext: '' }],
  ])('rejects a mint body with %s with 400 before auth', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'POST', url: LINK, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('does not ask a link holder for credentials: a malformed id is 400, not 401', async () => {
    app = withIdlePool()
    const res = await app.inject({ method: 'GET', url: `${LINK}/not-a-link` })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it.each(['A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'g'.repeat(32), 'a'.repeat(64)])(
    'rejects the link id %s (not 32 lowercase hex) with 400',
    async (segment) => {
      app = withIdlePool()
      expect((await app.inject({ method: 'GET', url: `${LINK}/${segment}` })).statusCode).toBe(400)
    },
  )

  it('rejects a query string on resolve with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: `${LINK}/${linkId}?x=1` })).statusCode).toBe(400)
  })

  it('a bare GET /v1/accounts/username/link falls to the username-hash rule (400), never a stray 200', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: LINK })).statusCode).toBe(400)
  })

  it('throttles resolve per IP before validation, so malformed probes spend the budget too', async () => {
    app = withIdlePool({ USERNAME_LINK_RESOLVE_PER_MIN: '2', RATE_LIMIT_PER_MIN: '100000' })
    for (let i = 0; i < 2; i += 1) expect((await app.inject({ method: 'GET', url: `${LINK}/bad` })).statusCode).toBe(400)
    const limited = await app.inject({ method: 'GET', url: `${LINK}/bad` })
    expect(limited.statusCode).toBe(429)
    expect(limited.json<ErrorBody>().error.code).toBe('RATE_LIMITED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_username_link_routes'
  let pool: Pool
  let passwordHash: string
  let discriminator = 1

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

  /** A registered account with device 1 and a confirmed username (rows written directly). */
  async function account(nickname = 'zephyrine'): Promise<{ aci: string, authorization: string, username: string }> {
    const aci = randomUUID()
    const username = canonicalUsername(nickname, discriminator++)
    await pool.query('INSERT INTO accounts (aci, number_hash, username, username_hash) VALUES ($1, $2, $3, $4)', [
      aci,
      randomBytes(32),
      username,
      usernameHash(username),
    ])
    await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 4242)', [aci, passwordHash])
    return { aci, authorization: basic(aci, 1, PASSWORD), username }
  }

  /** An app whose generic limit never interferes, so a test pins only what it means to. */
  function appWith(
    env: NodeJS.ProcessEnv = {},
    { logStream = new LogCapture(), logLevel = 'warn', now = manualClock().now } = {},
  ): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000', ...env }), {
      logStream,
      logLevel,
      accounts: { pool, now },
    })
  }

  async function mint(authorization: string, ciphertext: Buffer) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'POST', url: LINK, payload: { usernameCiphertext: ciphertext.toString('base64url') }, headers: { authorization } })
  }

  async function mintedId(authorization: string, ciphertext: Buffer): Promise<string> {
    const res = await mint(authorization, ciphertext)
    expect(res.statusCode).toBe(200)
    return res.json<{ linkId: string }>().linkId
  }

  async function resolve(linkId: string, remoteAddress = '203.0.113.7') {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'GET', url: `${LINK}/${linkId}`, remoteAddress })
  }

  async function usernameRow(aci: string): Promise<{ username: string | null, username_hash: Buffer | null }> {
    const { rows } = await pool.query<{ username: string | null, username_hash: Buffer | null }>(
      'SELECT username, username_hash FROM accounts WHERE aci = $1',
      [aci],
    )
    const row = rows[0]
    if (row === undefined) throw new Error('no account')
    return row
  }

  it('AC1: a minted link resolves, without credentials, to exactly the stored ciphertext; no username in the response or logs', async () => {
    const capture = new LogCapture()
    app = appWith({}, { logStream: capture, logLevel: 'info' })
    const owner = await account()
    const ciphertext = randomBytes(64)
    const mintRes = await mint(owner.authorization, ciphertext)
    expect(mintRes.statusCode).toBe(200)
    const body = mintRes.json<{ linkId: string }>()
    expect(Object.keys(body)).toEqual(['linkId'])
    expect(body.linkId).toMatch(/^[0-9a-f]{32}$/)

    const res = await resolve(body.linkId)
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ usernameCiphertext: ciphertext.toString('base64url') })
    expect(res.body).not.toContain(owner.username)
    expect(res.body).not.toContain(owner.aci)

    // onResponse logging can trail inject(): wait for both completion lines.
    for (let n = 1; n <= 2; n += 1) {
      await capture.waitFor(`request ${n} completed`, () => capture.lines().filter((l) => l['msg'] === 'request completed').length >= n)
    }
    const all = capture.raw.join('\n')
    expect(all).not.toContain(owner.username)
    expect(all).not.toContain('zephyrine')
    expect(all).not.toContain(ciphertext.toString('base64url'))
  })

  it('AC2: a link reset makes the previous id 404 while the new one resolves, and the username is unchanged', async () => {
    app = appWith()
    const owner = await account()
    const before = await usernameRow(owner.aci)
    const first = await mintedId(owner.authorization, Buffer.from('first-ciphertext'))
    const second = await mintedId(owner.authorization, Buffer.from('second-ciphertext'))
    expect(second).not.toBe(first)

    const old = await resolve(first)
    expect(old.statusCode).toBe(404)
    expect(old.json<ErrorBody>().error.code).toBe('NOT_FOUND')
    expect((await resolve(second)).json()).toEqual({ usernameCiphertext: Buffer.from('second-ciphertext').toString('base64url') })
    expect(await usernameRow(owner.aci)).toEqual(before)
  })

  it('AC2: DELETE revokes the link (204) and the id then 404s exactly like a never-minted one; the username is unchanged', async () => {
    app = appWith()
    const owner = await account()
    const before = await usernameRow(owner.aci)
    const linkId = await mintedId(owner.authorization, Buffer.from('c'))
    const deleted = await app.inject({ method: 'DELETE', url: LINK, headers: { authorization: owner.authorization } })
    expect(deleted.statusCode).toBe(204)
    expect(deleted.body).toBe('')

    const revoked = await resolve(linkId)
    const never = await resolve(randomBytes(16).toString('hex'))
    expect(revoked.statusCode).toBe(404)
    expect(never.statusCode).toBe(404)
    expect(revoked.json<ErrorBody>().error.message).toBe(never.json<ErrorBody>().error.message)
    expect(await usernameRow(owner.aci)).toEqual(before)
  })

  it('AC3: 31 resolutions from one IP in a minute: the 31st is 429; another IP and the next minute are unaffected', async () => {
    const clock = manualClock()
    app = appWith({ USERNAME_LINK_RESOLVE_PER_MIN: '30' }, { now: clock.now })
    const owner = await account()
    const linkId = await mintedId(owner.authorization, Buffer.from('c'))
    for (let i = 0; i < 30; i += 1) expect((await resolve(linkId)).statusCode, `resolve ${i + 1}`).toBe(200)

    const limited = await resolve(linkId)
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
    const body = limited.json<ErrorBody>()
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBeGreaterThanOrEqual(1)

    // Per IP: another caller still has its own budget.
    expect((await resolve(linkId, '198.51.100.9')).statusCode).toBe(200)
    // A minute later every one of them has aged out of the window.
    clock.advance(60_000)
    expect((await resolve(linkId)).statusCode).toBe(200)
  })

  it('AC3: 31 resolutions from one IP SPREAD across a minute: the 31st is still 429 (an exact window, not a refilling bucket)', async () => {
    const clock = manualClock()
    app = appWith({ USERNAME_LINK_RESOLVE_PER_MIN: '30' }, { now: clock.now })
    const owner = await account()
    const linkId = await mintedId(owner.authorization, Buffer.from('c'))
    // One resolution every 1.9 s: the 30th lands 55.1 s after the first.
    for (let i = 0; i < 30; i += 1) {
      expect((await resolve(linkId)).statusCode, `resolve ${i + 1}`).toBe(200)
      clock.advance(1_900)
    }

    // 57 s after the first: all 30 are still inside the minute, so the 31st is refused
    // until the first one ages out, 3 s from now.
    const limited = await resolve(linkId)
    expect(limited.statusCode).toBe(429)
    expect(limited.json<ErrorBody>().retryAfter).toBe(3)

    // Still refused 1 ms short of the minute; at exactly 60 s the first ages out and frees ONE slot.
    clock.advance(2_999)
    expect((await resolve(linkId)).statusCode).toBe(429)
    clock.advance(1)
    expect((await resolve(linkId)).statusCode).toBe(200)
    expect((await resolve(linkId)).statusCode).toBe(429)
  })

  it('AC3: the default budget is 30 per minute when USERNAME_LINK_RESOLVE_PER_MIN is unset', async () => {
    const env: NodeJS.ProcessEnv = { ...TEST_ENV, RATE_LIMIT_PER_MIN: '100000' }
    delete env['USERNAME_LINK_RESOLVE_PER_MIN']
    app = buildApp(testConfig(env), { logStream: new LogCapture(), logLevel: 'warn', accounts: { pool, now: manualClock().now } })
    const missing = randomBytes(16).toString('hex')
    for (let i = 0; i < 30; i += 1) expect((await resolve(missing)).statusCode, `resolve ${i + 1}`).toBe(404)
    expect((await resolve(missing)).statusCode).toBe(429)
  })

  it('refuses to mint (409) for an account without a confirmed username', async () => {
    app = appWith()
    const owner = await account()
    await pool.query('UPDATE accounts SET username = NULL, username_hash = NULL WHERE aci = $1', [owner.aci])
    const res = await mint(owner.authorization, Buffer.from('c'))
    expect(res.statusCode).toBe(409)
    expect(res.json<ErrorBody>().error.code).toBe('USERNAME_NOT_SET')
  })

  it('deleting the username also revokes its link', async () => {
    app = appWith()
    const owner = await account()
    const linkId = await mintedId(owner.authorization, Buffer.from('c'))
    expect((await app.inject({ method: 'DELETE', url: '/v1/accounts/username', headers: { authorization: owner.authorization } })).statusCode).toBe(204)
    expect((await resolve(linkId)).statusCode).toBe(404)
  })

  it('accepts a 128-byte ciphertext and refuses a non-canonical base64url encoding', async () => {
    app = appWith()
    const owner = await account()
    const max = randomBytes(128)
    const linkId = await mintedId(owner.authorization, max)
    expect((await resolve(linkId)).json()).toEqual({ usernameCiphertext: max.toString('base64url') })
    // 'Zh' decodes to one byte but re-encodes as 'Zg': stray bits would be silently dropped.
    const res = await app.inject({ method: 'POST', url: LINK, payload: { usernameCiphertext: 'Zh' }, headers: { authorization: owner.authorization } })
    expect(res.statusCode).toBe(400)
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_FAILED')
  })
})
