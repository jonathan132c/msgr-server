import { createHash, randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { connectRaw, listen } from '../testing/ws-client.js'
import type { RawClient } from '../testing/ws-client.js'
import { LINK_CODE_LENGTH, MAX_DEVICES } from './device-store.js'
import type { DeviceInfo, LinkResult, NewLinkedDevice, UnlinkResult } from './device-store.js'
import { CLOSE_UNLINKED, registerDeviceLinkRoute, registerDeviceRoutes } from './routes.js'
import { sweepExpiredLinkCodesOnce } from './sweep.js'

const DB_SUITE = 'linked device routes (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'
const NEW_PASSWORD = 'linked-device-password-0123456789'
const LINK = '/v1/devices/link'
const LINK_CODE = '/v1/devices/link-code'
const DEVICES = '/v1/devices'

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

function linkBody(linkCode: string, registrationId = 4242): Record<string, unknown> {
  return { linkCode, registrationId, device: { name: 'Tablet', password: NEW_PASSWORD } }
}

const WELL_FORMED_CODE = 'A'.repeat(LINK_CODE_LENGTH)

let app: FastifyInstance | undefined
const clients: RawClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.socket.terminate()
  await app?.close()
  app = undefined
})

/** A store fake that records every call, so a test can prove a refusal reached no store. */
class FakeDevices {
  readonly calls: string[] = []
  linkResult: LinkResult = { kind: 'linked', aci: '7c3f2a0e-1b2c-4d5e-8f90-123456789abc', deviceId: 2 }
  unlinkResult: UnlinkResult = { kind: 'unlinked' }

  async mintLinkCode(aci: string, mintedBy: number): Promise<string> {
    this.calls.push(`mint ${aci} ${mintedBy}`)
    return WELL_FORMED_CODE
  }

  async listDevices(aci: string): Promise<DeviceInfo[]> {
    this.calls.push(`list ${aci}`)
    return [{ deviceId: 1, name: 'Phone', created: 1, lastSeen: 2 }]
  }

  async unlinkDevice(aci: string, deviceId: number): Promise<UnlinkResult> {
    this.calls.push(`unlink ${aci} ${deviceId}`)
    return this.unlinkResult
  }

  async link(input: NewLinkedDevice): Promise<LinkResult> {
    this.calls.push(`link ${input.registrationId}`)
    return this.linkResult
  }
}

describe('device routes: the primary-only guard and the link status mapping (no database)', () => {
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  let devices: FakeDevices
  let closed: string[]

  /** A bare app whose "device auth" trusts an x-device header, so the guard is tested without Argon2id or Postgres. */
  function fakeAuthApp(): FastifyInstance {
    devices = new FakeDevices()
    closed = []
    const built = Fastify()
    built.decorateRequest('device', null)
    built.addHook('preHandler', async (request) => {
      request.device = { aci, deviceId: Number(request.headers['x-device'] ?? '1') }
    })
    registerDeviceRoutes(built, {
      devices,
      closeDevice: (closedAci, deviceId, code) => {
        closed.push(`${closedAci} ${deviceId} ${code}`)
      },
    })
    registerDeviceLinkRoute(built, { devices })
    return built
  }

  it('AC5: device 2 DELETE /devices/1 is 403 NOT_PRIMARY_DEVICE and reaches no store', async () => {
    app = fakeAuthApp()
    const res = await app.inject({ method: 'DELETE', url: `${DEVICES}/1`, headers: { 'x-device': '2' } })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('NOT_PRIMARY_DEVICE')
    expect(devices.calls).toEqual([])
  })

  it.each([
    ['list the devices', 'GET', DEVICES],
    ['mint a link code', 'POST', LINK_CODE],
    ['unlink another linked device', 'DELETE', `${DEVICES}/3`],
  ] as const)('a linked device cannot %s (403, no store call)', async (_what, method, url) => {
    app = fakeAuthApp()
    const res = await app.inject({ method, url, headers: { 'x-device': '2' } })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('NOT_PRIMARY_DEVICE')
    expect(devices.calls).toEqual([])
  })

  it('a linked device may unlink itself, and its live socket is closed', async () => {
    app = fakeAuthApp()
    const res = await app.inject({ method: 'DELETE', url: `${DEVICES}/2`, headers: { 'x-device': '2' } })
    expect(res.statusCode).toBe(204)
    expect(devices.calls).toEqual([`unlink ${aci} 2`])
    expect(closed).toEqual([`${aci} 2 ${CLOSE_UNLINKED}`])
  })

  it('the primary cannot unlink itself (403 CANNOT_UNLINK_PRIMARY, no store call)', async () => {
    app = fakeAuthApp()
    const res = await app.inject({ method: 'DELETE', url: `${DEVICES}/1` })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('CANNOT_UNLINK_PRIMARY')
    expect(devices.calls).toEqual([])
  })

  it('unlinking a device that does not exist is 404 and closes nothing', async () => {
    app = fakeAuthApp()
    devices.unlinkResult = { kind: 'not-found' }
    const res = await app.inject({ method: 'DELETE', url: `${DEVICES}/4` })
    expect(res.statusCode).toBe(404)
    expect((res.json() as ErrorBody).error.code).toBe('DEVICE_NOT_FOUND')
    expect(closed).toEqual([])
  })

  it('the primary mints a code and lists its devices', async () => {
    app = fakeAuthApp()
    expect((await app.inject({ method: 'POST', url: LINK_CODE })).json()).toEqual({ linkCode: WELL_FORMED_CODE })
    expect((await app.inject({ method: 'GET', url: DEVICES })).json()).toEqual({
      devices: [{ deviceId: 1, name: 'Phone', created: 1, lastSeen: 2 }],
    })
  })

  it.each([
    [{ kind: 'device-limit' }, 409, 'DEVICE_LIMIT'],
    [{ kind: 'used' }, 410, 'LINK_CODE_USED'],
    [{ kind: 'expired' }, 410, 'LINK_CODE_EXPIRED'],
    [{ kind: 'not-found' }, 404, 'LINK_CODE_NOT_FOUND'],
  ] as const)('maps a %o link to %i %s', async (result, status, code) => {
    app = fakeAuthApp()
    devices.linkResult = result
    const res = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(WELL_FORMED_CODE) })
    expect(res.statusCode).toBe(status)
    expect((res.json() as ErrorBody).error.code).toBe(code)
  })
})

describe('device routes on the production wiring before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(env: NodeJS.ProcessEnv = {}, now?: () => number): FastifyInstance {
    return buildApp(testConfig(env), { logStream: new LogCapture(), accounts: { pool: idlePool, ...(now === undefined ? {} : { now }) } })
  }

  it('registers the primary routes behind device auth', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'POST', url: LINK_CODE })).statusCode).toBe(401)
    expect((await app.inject({ method: 'GET', url: DEVICES })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `${DEVICES}/2` })).statusCode).toBe(401)
  })

  it('does not register any of them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: DEVICES })).statusCode).toBe(404)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: linkBody(WELL_FORMED_CODE) })).statusCode).toBe(404)
  })

  it.each([
    ['a short link code', linkBody('abc')],
    ['a link code with a padding character', linkBody(`${'A'.repeat(LINK_CODE_LENGTH - 1)}=`)],
    ['registration id 0', linkBody(WELL_FORMED_CODE, 0)],
    ['a short device password', { linkCode: WELL_FORMED_CODE, registrationId: 1, device: { name: 'x', password: 'short' } }],
    ['an aci in the body', { ...linkBody(WELL_FORMED_CODE), aci: randomUUID() }],
    ['a client-chosen device id', { ...linkBody(WELL_FORMED_CODE), deviceId: 2 }],
    ['no device', { linkCode: WELL_FORMED_CODE, registrationId: 1 }],
  ])('PUT /devices/link rejects %s with 400 before any store call', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url: LINK, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('rejects a malformed device id with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'DELETE', url: `${DEVICES}/01` })).statusCode).toBe(400)
    expect((await app.inject({ method: 'DELETE', url: `${DEVICES}/x` })).statusCode).toBe(400)
  })

  it('throttles PUT /devices/link per IP before validation (429)', async () => {
    app = withIdlePool({ RATE_LIMIT_PER_MIN: '2' }, () => 0)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: {} })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: {} })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: {} })).statusCode).toBe(429)
  })

  it('redacts a link code from every log line', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const linkCode = randomBytes(32).toString('base64url')
    app.log.warn({ linkCode, body: { linkCode } }, 'redaction probe')
    const line = await capture.waitFor('redaction probe', (l) => l['msg'] === 'redaction probe')
    expect(line['linkCode']).toBe('[Redacted]')
    expect(capture.raw.join('\n')).not.toContain(linkCode)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_device_routes'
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

  async function account(deviceIds: readonly number[]): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const deviceId of deviceIds) {
      await pool.query(
        'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, $3, $4)',
        [aci, deviceId, passwordHash, 100 + deviceId],
      )
    }
    return aci
  }

  async function deviceIds(aci: string): Promise<number[]> {
    const { rows } = await pool.query<{ device_id: number }>('SELECT device_id FROM devices WHERE aci = $1 ORDER BY device_id', [aci])
    return rows.map((r) => r.device_id)
  }

  function appWith(capture = new LogCapture()): FastifyInstance {
    return buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: capture, accounts: { pool } })
  }

  async function mint(aci: string): Promise<string> {
    const res = await app!.inject({ method: 'POST', url: LINK_CODE, headers: { authorization: basic(aci, 1, PASSWORD) } })
    expect(res.statusCode).toBe(200)
    const { linkCode } = res.json() as { linkCode: string }
    expect(linkCode).toHaveLength(LINK_CODE_LENGTH)
    return linkCode
  }

  it('links a new device as device 2 with its own credential, storing only the code hash', async () => {
    const aci = await account([1])
    const capture = new LogCapture()
    app = appWith(capture)
    const linkCode = await mint(aci)

    const res = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode, 777) })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ aci, deviceId: 2 })
    const { rows } = await pool.query<{ registration_id: number, password_hash: string }>(
      'SELECT registration_id, password_hash FROM devices WHERE aci = $1 AND device_id = 2',
      [aci],
    )
    expect(rows[0]?.registration_id).toBe(777)
    expect(rows[0]?.password_hash).toMatch(/^\$argon2id\$/)
    // The new credential authenticates (DELETE /v1/accounts/push is idempotent: 204 with nothing stored).
    const probe = await app.inject({ method: 'DELETE', url: '/v1/accounts/push', headers: { authorization: basic(aci, 2, NEW_PASSWORD) } })
    expect(probe.statusCode).toBe(204)

    const { rows: codes } = await pool.query<{ code_hash: Buffer }>('SELECT code_hash FROM link_codes WHERE aci = $1', [aci])
    expect(codes).toHaveLength(1)
    expect(codes[0]?.code_hash.equals(createHash('sha256').update(linkCode).digest())).toBe(true)
    await app.close()
    app = undefined
    expect(capture.raw.join('\n')).not.toContain(linkCode)
    expect(capture.raw.join('\n')).not.toContain(NEW_PASSWORD)
  })

  it('AC2: with 5 devices, a sixth link is 409 and adds no row', async () => {
    const aci = await account([1, 2, 3, 4, 5])
    app = appWith()
    const linkCode = await mint(aci)
    const res = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })
    expect(res.statusCode).toBe(409)
    expect((res.json() as ErrorBody).error.code).toBe('DEVICE_LIMIT')
    expect(await deviceIds(aci)).toEqual([1, 2, 3, 4, 5])
    expect(MAX_DEVICES).toBe(5)
  })

  it('two concurrent links for the fourth and fifth slots never exceed the cap', async () => {
    const aci = await account([1, 2, 3, 4])
    app = appWith()
    const a = await mint(aci)
    const b = await mint(aci)
    const results = await Promise.all([
      app.inject({ method: 'PUT', url: LINK, payload: linkBody(a) }),
      app.inject({ method: 'PUT', url: LINK, payload: linkBody(b) }),
    ])
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409])
    expect(await deviceIds(aci)).toEqual([1, 2, 3, 4, 5])
  })

  it('AC3: a link code already used once answers 410 on the second PUT', async () => {
    const aci = await account([1])
    app = appWith()
    const linkCode = await mint(aci)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })).statusCode).toBe(200)
    const again = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })
    expect(again.statusCode).toBe(410)
    expect((again.json() as ErrorBody).error.code).toBe('LINK_CODE_USED')
    expect(await deviceIds(aci)).toEqual([1, 2])
  })

  it('AC3: a used code still answers 410 after it has expired and the link-code sweep has run', async () => {
    const aci = await account([1])
    app = appWith()
    const linkCode = await mint(aci)
    expect((await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })).statusCode).toBe(200)
    await pool.query("UPDATE link_codes SET expires_at = now() - interval '1 hour' WHERE aci = $1", [aci])
    expect(await sweepExpiredLinkCodesOnce(pool)).toBe(0)
    const late = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })
    expect(late.statusCode).toBe(410)
    expect((late.json() as ErrorBody).error.code).toBe('LINK_CODE_USED')
    expect(await deviceIds(aci)).toEqual([1, 2])
  })

  it('an expired code is 410 LINK_CODE_EXPIRED and an unknown one 404, neither linking anything', async () => {
    const aci = await account([1])
    app = appWith()
    const linkCode = await mint(aci)
    await pool.query("UPDATE link_codes SET expires_at = now() - interval '1 second' WHERE aci = $1", [aci])
    const expired = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })
    expect(expired.statusCode).toBe(410)
    expect((expired.json() as ErrorBody).error.code).toBe('LINK_CODE_EXPIRED')
    const unknown = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(randomBytes(32).toString('base64url')) })
    expect(unknown.statusCode).toBe(404)
    expect(await deviceIds(aci)).toEqual([1])
  })

  it('re-registration (deleting the devices) voids every code the previous holder minted', async () => {
    const aci = await account([1])
    app = appWith()
    const linkCode = await mint(aci)
    await pool.query('DELETE FROM devices WHERE aci = $1', [aci])
    expect((await app.inject({ method: 'PUT', url: LINK, payload: linkBody(linkCode) })).statusCode).toBe(404)
  })

  it('reuses the lowest free device id after an unlink', async () => {
    const aci = await account([1, 2, 4])
    app = appWith()
    const res = await app.inject({ method: 'PUT', url: LINK, payload: linkBody(await mint(aci)) })
    expect(res.json()).toEqual({ aci, deviceId: 3 })
  })

  it('AC5: device 2 DELETE /devices/1 is 403 and device 1 is untouched', async () => {
    const aci = await account([1, 2])
    app = appWith()
    const res = await app.inject({ method: 'DELETE', url: `${DEVICES}/1`, headers: { authorization: basic(aci, 2, PASSWORD) } })
    expect(res.statusCode).toBe(403)
    expect((res.json() as ErrorBody).error.code).toBe('NOT_PRIMARY_DEVICE')
    expect(await deviceIds(aci)).toEqual([1, 2])
  })

  it('the primary lists its devices and unlinks device 2 with its prekeys and mail, closing its live socket', async () => {
    const aci = await account([1, 2])
    await pool.query("UPDATE devices SET name_ciphertext = convert_to('Tablet', 'UTF8') WHERE aci = $1 AND device_id = 2", [aci])
    await pool.query(
      'INSERT INTO one_time_prekeys (aci, device_id, key_id, public_key) VALUES ($1, 2, 1, $2), ($1, 1, 1, $2)',
      [aci, randomBytes(33)],
    )
    await pool.query(
      `INSERT INTO messages (guid, destination_aci, destination_device_id, type, content, expires_at)
       VALUES ($1, $3, 2, 1, $4, now() + interval '1 day'), ($2, $3, 1, 1, $4, now() + interval '1 day')`,
      [randomUUID(), randomUUID(), aci, randomBytes(16)],
    )
    app = appWith()
    const port = await listen(app)
    const delivery = await connectRaw(port, '/v1/websocket', basic(aci, 2, PASSWORD))
    if (delivery.kind !== 'open') throw new Error(`expected device 2's socket to open, got ${JSON.stringify(delivery)}`)
    clients.push(delivery.client)
    const authorization = basic(aci, 1, PASSWORD)

    const listed = await app.inject({ method: 'GET', url: DEVICES, headers: { authorization } })
    expect(listed.statusCode).toBe(200)
    const body = listed.json() as { devices: DeviceInfo[] }
    expect(body.devices.map((d) => [d.deviceId, d.name])).toEqual([[1, null], [2, 'Tablet']])
    expect(body.devices.every((d) => Number.isInteger(d.created) && Number.isInteger(d.lastSeen))).toBe(true)

    const del = await app.inject({ method: 'DELETE', url: `${DEVICES}/2`, headers: { authorization } })
    expect(del.statusCode).toBe(204)
    expect((await delivery.client.waitForClose()).code).toBe(CLOSE_UNLINKED)
    expect(await deviceIds(aci)).toEqual([1])
    const keys = await pool.query<{ device_id: number }>('SELECT device_id FROM one_time_prekeys WHERE aci = $1', [aci])
    expect(keys.rows.map((r) => r.device_id)).toEqual([1])
    const mail = await pool.query<{ destination_device_id: number }>('SELECT destination_device_id FROM messages WHERE destination_aci = $1', [aci])
    expect(mail.rows.map((r) => r.destination_device_id)).toEqual([1])
    // The unlinked credential no longer authenticates.
    const probe = await app.inject({ method: 'DELETE', url: '/v1/accounts/push', headers: { authorization: basic(aci, 2, PASSWORD) } })
    expect(probe.statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `${DEVICES}/2`, headers: { authorization } })).statusCode).toBe(404)
  })
})
