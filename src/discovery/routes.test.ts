import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { numberHash } from '../crypto/number-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { MAX_DISCOVERY_HASHES } from './routes.js'

const DB_SUITE = 'discovery routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const NUMBERS = '/v1/discovery/numbers'
const PEPPER = '/v1/discovery/pepper'
const DISCOVERABILITY = '/v1/accounts/discoverability'
const PASSWORD = 'device-password-0123456789abcdef'
const TEST_PEPPER = TEST_ENV['NUMBER_HASH_PEPPER'] ?? ''

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
  retryAfter?: number
}

interface Match {
  numberHash: string
  aci: string
}

/** A wire number_hash: base64 of HMAC-SHA256(E.164) under the test pepper. */
function wireHash(e164: string): string {
  return numberHash(e164, TEST_PEPPER).toString('base64')
}

/** n distinct, well-formed hashes no account holds. */
function strangers(n: number): string[] {
  return Array.from({ length: n }, () => randomBytes(32).toString('base64'))
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A clock the test moves by hand, so "within a minute" holds by construction rather than by luck. */
function manualClock(): { now: () => number, advance: (ms: number) => void } {
  let t = Date.now()
  return { now: () => t, advance: (ms) => { t += ms } }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('discovery routes: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers both routes behind device auth: no credential is 401 and never the pepper', async () => {
    app = withIdlePool()
    const pepper = await app.inject({ method: 'GET', url: PEPPER })
    expect(pepper.statusCode).toBe(401)
    expect(pepper.body).not.toContain(Buffer.from(TEST_PEPPER).toString('base64'))
    expect((await app.inject({ method: 'POST', url: NUMBERS, payload: { hashes: strangers(1) } })).statusCode).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: PEPPER })).statusCode).toBe(404)
  })

  it('AC2: a batch of 1,001 hashes is 400 VALIDATION_FAILED', async () => {
    app = withIdlePool()
    const res = await app.inject({ method: 'POST', url: NUMBERS, payload: { hashes: strangers(MAX_DISCOVERY_HASHES + 1) } })
    expect(res.statusCode).toBe(400)
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_FAILED')
  })

  it('AC2 boundary: a batch of exactly 1,000 hashes passes validation (then meets device auth)', async () => {
    app = withIdlePool()
    expect(MAX_DISCOVERY_HASHES).toBe(1000)
    const res = await app.inject({ method: 'POST', url: NUMBERS, payload: { hashes: strangers(1000) } })
    expect(res.statusCode).toBe(401)
  })

  it.each([
    ['an empty batch', { hashes: [] }],
    ['a hex hash (the wire contract says base64)', { hashes: [randomBytes(32).toString('hex')] }],
    ['a 31-byte hash', { hashes: [randomBytes(31).toString('base64')] }],
    ['an unpadded hash', { hashes: [randomBytes(32).toString('base64').slice(0, 43)] }],
    ['a non-canonical last character', { hashes: [`${'A'.repeat(42)}B=`] }],
    ['a non-string hash', { hashes: [42] }],
    ['a missing hashes', {}],
    ['an unknown key', { hashes: strangers(1), numbers: ['+15550100000'] }],
  ])('rejects %s with 400', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'POST', url: NUMBERS, payload })
    expect(res.statusCode).toBe(400)
    expect(res.json<ErrorBody>().error.code).toBe('VALIDATION_FAILED')
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_discovery_routes'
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

  /** A registered account for e164 with device 1 (rows written directly). */
  async function account(e164: string): Promise<{ aci: string, authorization: string }> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, numberHash(e164, TEST_PEPPER)])
    await pool.query('INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 4242)', [aci, passwordHash])
    return { aci, authorization: basic(aci, 1, PASSWORD) }
  }

  /** An app whose generic limit never interferes, so a test pins only the discovery limits. */
  function appWith(
    env: NodeJS.ProcessEnv = {},
    clock = manualClock(),
    logStream = new LogCapture(),
    logLevel = 'warn',
  ): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000', ...env }), {
      logStream,
      logLevel,
      accounts: { pool, now: clock.now },
    })
  }

  async function discover(authorization: string, hashes: string[]) {
    if (app === undefined) throw new Error('no app')
    return app.inject({ method: 'POST', url: NUMBERS, payload: { hashes }, headers: { authorization } })
  }

  /** Row count of every base table in the suite's schema, enumerated so a future table cannot escape the check. */
  async function rowCounts(): Promise<Record<string, number>> {
    const { rows: tables } = await pool.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema],
    )
    const counts: Record<string, number> = {}
    for (const { name } of tables) {
      const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${name}"`)
      counts[name] = rows[0]?.n ?? -1
    }
    return counts
  }

  it('AC1: an account with byNumber: false is absent from the response; a discoverable one is returned as {numberHash, aci}', async () => {
    app = appWith()
    const caller = await account('+15550700001')
    const shown = await account('+15550700002')
    const hidden = await account('+15550700003')
    const off = await app.inject({ method: 'PUT', url: DISCOVERABILITY, payload: { byNumber: false }, headers: { authorization: hidden.authorization } })
    expect(off.statusCode).toBe(204)

    const res = await discover(caller.authorization, [wireHash('+15550700002'), wireHash('+15550700003'), ...strangers(3)])
    expect(res.statusCode).toBe(200)
    const body = res.json<{ matches: Match[] }>()
    expect(body).toEqual({ matches: [{ numberHash: wireHash('+15550700002'), aci: shown.aci }] })
    expect(res.body).not.toContain(hidden.aci)
    expect(res.body).not.toContain(wireHash('+15550700003'))
  })

  it('AC1: turning byNumber back on makes the account findable again', async () => {
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '100' })
    const caller = await account('+15550700011')
    const owner = await account('+15550700012')
    const put = (byNumber: boolean) =>
      app?.inject({ method: 'PUT', url: DISCOVERABILITY, payload: { byNumber }, headers: { authorization: owner.authorization } })
    await put(false)
    expect((await discover(caller.authorization, [wireHash('+15550700012')])).json<{ matches: Match[] }>().matches).toEqual([])
    await put(true)
    expect((await discover(caller.authorization, [wireHash('+15550700012')])).json<{ matches: Match[] }>().matches).toEqual([
      { numberHash: wireHash('+15550700012'), aci: owner.aci },
    ])
  })

  it('GET /v1/discovery/pepper lets a client compute the very hash discovery matches on', async () => {
    app = appWith()
    const caller = await account('+15550700021')
    const target = await account('+15550700022')
    const res = await app.inject({ method: 'GET', url: PEPPER, headers: { authorization: caller.authorization } })
    expect(res.statusCode).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    const { pepper } = res.json<{ pepper: string }>()
    // What MSGR-2.8/2.9 clients do: HMAC-SHA256 over the E.164 string, keyed by the decoded pepper bytes.
    const clientHash = createHmac('sha256', Buffer.from(pepper, 'base64')).update('+15550700022', 'utf8').digest('base64')
    const found = await discover(caller.authorization, [clientHash])
    expect(found.json<{ matches: Match[] }>().matches).toEqual([{ numberHash: clientHash, aci: target.aci }])
  })

  it('AC3: a third discovery request within a minute is 429, even 45 s in; the minute after, it is admitted', async () => {
    const clock = manualClock()
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '2' }, clock)
    const caller = await account('+15550700031')
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(200)
    clock.advance(1_000)
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(200)
    clock.advance(44_000)
    const limited = await discover(caller.authorization, strangers(1))
    expect(limited.statusCode).toBe(429)
    const body = limited.json<ErrorBody>()
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.retryAfter).toBe(15)
    expect(limited.headers['retry-after']).toBe('15')
    // Per account: another caller has its own two.
    expect((await discover((await account('+15550700032')).authorization, strangers(1))).statusCode).toBe(200)
    clock.advance(15_000)
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(200)
  })

  it('limits hashes per account per UTC day: a batch overrunning DISCOVERY_HASHES_PER_DAY is 429 and spends nothing', async () => {
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '100', DISCOVERY_HASHES_PER_DAY: '1500' })
    const caller = await account('+15550700041')
    expect((await discover(caller.authorization, strangers(1000))).statusCode).toBe(200)
    const limited = await discover(caller.authorization, strangers(1000))
    expect(limited.statusCode).toBe(429)
    expect(limited.json<ErrorBody>().retryAfter).toBeGreaterThanOrEqual(1)
    expect(limited.json<ErrorBody>().retryAfter).toBeLessThanOrEqual(86_400)
    expect((await discover(caller.authorization, strangers(500))).statusCode).toBe(200)
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(429)
  })

  it('a 400 batch spends neither the minute nor the day budget', async () => {
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '2', DISCOVERY_HASHES_PER_DAY: '1000' })
    const caller = await account('+15550700051')
    for (let i = 0; i < 3; i += 1) expect((await discover(caller.authorization, strangers(1001))).statusCode).toBe(400)
    expect((await discover(caller.authorization, strangers(1000))).statusCode).toBe(200)
  })

  /**
   * Every row of every base table in the suite's schema, with its xmin (the id of the transaction that last
   * inserted or updated it). Postgres stamps a fresh xmin on ANY insert or update, even one that rewrites a row
   * with identical values, so two equal snapshots prove no row was inserted, updated or deleted in between —
   * strictly stronger than equal row counts, which an UPDATE (or a DELETE plus an INSERT) leaves unchanged.
   */
  async function snapshot(): Promise<Record<string, string[]>> {
    const { rows: tables } = await pool.query<{ name: string }>(
      `SELECT table_name AS name FROM information_schema.tables
       WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY table_name`,
      [schema],
    )
    const all: Record<string, string[]> = {}
    for (const { name } of tables) {
      const { rows } = await pool.query<{ r: string }>(
        `SELECT xmin::text || ' ' || to_jsonb(t)::text AS r FROM "${name}" t ORDER BY 1`,
      )
      all[name] = rows.map(({ r }) => r)
    }
    return all
  }

  /** The traffic AC4 is about: a matching batch, a pepper fetch, an admitted batch and a rate-limited one. */
  async function discoveryTraffic(caller: { authorization: string }, target: { aci: string }): Promise<void> {
    if (app === undefined) throw new Error('no app')
    const res = await discover(caller.authorization, [wireHash('+15550700062'), ...strangers(999)])
    expect(res.json<{ matches: Match[] }>().matches).toEqual([{ numberHash: wireHash('+15550700062'), aci: target.aci }])
    expect((await app.inject({ method: 'GET', url: PEPPER, headers: { authorization: caller.authorization } })).statusCode).toBe(200)
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(200)
    expect((await discover(caller.authorization, strangers(1))).statusCode).toBe(429)
  }

  it('AC4: no table row is inserted, updated or deleted by a discovery request, a refused one or a pepper fetch (row counts, contents and xmin before and after)', async () => {
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '2' })
    const caller = await account('+15550700061')
    const target = await account('+15550700062')
    await account('+15550700063')
    // A just-seen device: device auth's throttled last_seen_at touch (a separate, shared concern pinned by the
    // next test) is a no-op inside its minute, so ANY row change below would be the discovery path's own.
    await pool.query('UPDATE devices SET last_seen_at = now()')
    const before = await snapshot()
    const counts = await rowCounts()
    expect(Object.keys(before)).toEqual(expect.arrayContaining(['accounts', 'devices', 'registration_sessions', 'messages']))
    expect(before['accounts']).toHaveLength(3)

    await discoveryTraffic(caller, target)

    expect(await rowCounts()).toEqual(counts)
    expect(await snapshot()).toEqual(before)
  })

  it('AC4 scope: with a stale last_seen_at, the only row written is device auth\'s shared touch of the caller\'s own device', async () => {
    app = appWith({ DISCOVERY_LOOKUPS_PER_MIN: '2' })
    const caller = await account('+15550700061')
    const target = await account('+15550700062')
    await account('+15550700063')
    await pool.query(`UPDATE devices SET last_seen_at = now() - interval '1 hour'`)
    const before = await snapshot()

    await discoveryTraffic(caller, target)

    const after = await snapshot()
    const { devices: devicesBefore = [], ...restBefore } = before
    const { devices: devicesAfter = [], ...restAfter } = after
    // Every other table: byte-identical rows and unchanged xmin.
    expect(restAfter).toEqual(restBefore)
    // devices: exactly one row changed — the caller's — and only in last_seen_at (the MSGR-1.4 touch every
    // authenticated route shares; not something discovery writes or could record a query in).
    const changed = devicesAfter.filter((r) => !devicesBefore.includes(r))
    expect(changed).toHaveLength(1)
    const strip = (r: string): string => {
      const { last_seen_at: _seen, ...rest } = JSON.parse(r.slice(r.indexOf(' ') + 1)) as Record<string, unknown>
      return JSON.stringify(rest)
    }
    expect(JSON.parse((changed[0] ?? '').slice((changed[0] ?? '').indexOf(' ') + 1))).toMatchObject({ aci: caller.aci })
    expect(devicesAfter.map(strip).sort()).toEqual(devicesBefore.map(strip).sort())
  })

  it('logs counts only: no hash, aci or pepper ever reaches a log line', async () => {
    const capture = new LogCapture()
    app = appWith({}, manualClock(), capture, 'info')
    const caller = await account('+15550700071')
    const target = await account('+15550700072')
    const asked = [wireHash('+15550700072'), ...strangers(2)]
    expect((await discover(caller.authorization, asked)).statusCode).toBe(200)
    expect((await app.inject({ method: 'GET', url: PEPPER, headers: { authorization: caller.authorization } })).statusCode).toBe(200)

    const lookup = await capture.waitFor('discovery lookup', (l) => l['msg'] === 'discovery lookup')
    expect(lookup['requested']).toBe(3)
    expect(lookup['matched']).toBe(1)
    // onResponse logging can trail inject(): wait for both completion lines before sweeping.
    await capture.waitFor('both requests completed', () => capture.lines().filter((l) => l['msg'] === 'request completed').length >= 2)

    const all = capture.raw.join('\n')
    for (const hash of asked) {
      expect(all).not.toContain(hash)
      expect(all).not.toContain(Buffer.from(hash, 'base64').toString('hex'))
    }
    expect(all).not.toContain(target.aci)
    expect(all).not.toContain(caller.aci)
    expect(all).not.toContain(TEST_PEPPER)
    expect(all).not.toContain(Buffer.from(TEST_PEPPER).toString('base64'))
  })
})
