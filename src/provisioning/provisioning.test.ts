import { randomBytes, randomUUID } from 'node:crypto'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { PassThrough } from 'node:stream'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { connectRaw, listen } from '../testing/ws-client.js'
import type { RawClient } from '../testing/ws-client.js'
import { CLOSE_PROVISIONED, CLOSE_PROVISIONING_TIMEOUT, ProvisioningRegistry } from './registry.js'
import { MAX_PROVISIONING_BODY_BYTES } from './routes.js'

const DB_SUITE = 'provisioning relay (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'
const ADDRESS = /^[A-Za-z0-9_-]{22}$/

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A contract-shaped envelope: 33-byte key, 12-byte nonce, ciphertext + tag, all base64. */
function envelope(ciphertextBytes = 96): { ephemeralPublicKey: string, nonce: string, ciphertext: string } {
  return {
    ephemeralPublicKey: Buffer.concat([Buffer.from([0x05]), randomBytes(32)]).toString('base64'),
    nonce: randomBytes(12).toString('base64'),
    ciphertext: randomBytes(ciphertextBytes).toString('base64'),
  }
}

let app: FastifyInstance | undefined
const clients: RawClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.socket.terminate()
  await app?.close()
  app = undefined
})

/** Open a provisioning socket and return it with the address from its first frame. */
async function provisioningSocket(port: number, path = '/v1/provisioning/address'): Promise<{ client: RawClient, address: string }> {
  const result = await connectRaw(port, path)
  if (result.kind !== 'open') throw new Error(`expected the provisioning upgrade to succeed, got ${JSON.stringify(result)}`)
  clients.push(result.client)
  const [first] = await result.client.waitForFrames(1)
  const frame = JSON.parse(first ?? '{}') as { address?: unknown }
  expect(Object.keys(frame)).toEqual(['address'])
  if (typeof frame.address !== 'string') throw new Error('first frame carried no address')
  return { client: result.client, address: frame.address }
}

describe('provisioning socket and relay before any database work (no database)', () => {
  // Never connects: the provisioning upgrade needs no database, and every PUT below is refused before auth.
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('upgrades without credentials on both paths and hands each socket its own unguessable address', async () => {
    const provisioning = new ProvisioningRegistry()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, provisioning })
    const port = await listen(app)
    const a = await provisioningSocket(port, '/v1/provisioning/address')
    const b = await provisioningSocket(port, '/provisioning/address')
    expect(a.address).toMatch(ADDRESS)
    expect(b.address).toMatch(ADDRESS)
    expect(a.address).not.toBe(b.address)
    expect(provisioning.size).toBe(2)
  })

  it('delivers exactly the relayed payload as the next frame, then closes; an address is good for one relay', async () => {
    const provisioning = new ProvisioningRegistry()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, provisioning })
    const port = await listen(app)
    const { client, address } = await provisioningSocket(port)
    const payload = JSON.stringify(envelope())
    expect(provisioning.deliver(address, payload)).toBe(true)
    const frames = await client.waitForFrames(2)
    expect(frames[1]).toBe(payload)
    expect((await client.waitForClose()).code).toBe(CLOSE_PROVISIONED)
    expect(provisioning.deliver(address, payload)).toBe(false)
    expect(provisioning.size).toBe(0)
  })

  it('refuses an unknown address', async () => {
    const provisioning = new ProvisioningRegistry()
    expect(provisioning.deliver('A'.repeat(22), '{}')).toBe(false)
    await provisioning.close()
  })

  it('closes a socket that waited past its timeout with CLOSE_PROVISIONING_TIMEOUT and forgets it', async () => {
    const provisioning = new ProvisioningRegistry({ timeoutMs: 50 })
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, provisioning })
    const port = await listen(app)
    const { client, address } = await provisioningSocket(port)
    expect((await client.waitForClose()).code).toBe(CLOSE_PROVISIONING_TIMEOUT)
    expect(provisioning.has(address)).toBe(false)
  })

  it('drops waiting sockets when the app closes', async () => {
    const provisioning = new ProvisioningRegistry()
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool }, provisioning })
    const port = await listen(app)
    const { client } = await provisioningSocket(port)
    await app.close()
    app = undefined
    await client.waitForClose()
    expect(provisioning.size).toBe(0)
  })

  it('refuses a query string with 400 and a neighbouring path with 404, without upgrading', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const port = await listen(app)
    expect(await connectRaw(port, '/v1/provisioning/address?x=1')).toMatchObject({ kind: 'refused', status: 400 })
    expect(await connectRaw(port, '/v1/provisioning/other')).toMatchObject({ kind: 'refused', status: 404 })
  })

  it('shares the per-IP upgrade budget with the delivery socket (429)', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '2' }), { logStream: new LogCapture(), accounts: { pool: idlePool, now: () => 0 } })
    const port = await listen(app)
    await provisioningSocket(port)
    expect(await connectRaw(port, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connectRaw(port, '/v1/provisioning/address')).toMatchObject({ kind: 'refused', status: 429 })
  })

  it('does not accept provisioning upgrades on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const port = await listen(app)
    expect((await connectRaw(port, '/v1/provisioning/address')).kind).not.toBe('open')
  })

  it('registers PUT /v1/provisioning/:address behind device auth', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: `/v1/provisioning/${'A'.repeat(22)}`, payload: envelope() })
    expect(res.statusCode).toBe(401)
  })

  it('keeps the live address out of the access log lines (ticket MSGR-11.4-SERVER)', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture, accounts: { pool: idlePool } })
    const address = randomBytes(16).toString('base64url')
    const put = await app.inject({ method: 'PUT', url: `/v1/provisioning/${address}`, payload: envelope() })
    expect(put.statusCode).toBe(401)
    const health = await app.inject({ method: 'GET', url: '/healthz' })
    expect(health.statusCode).toBe(200)
    // onResponse logging can trail inject(): wait for the healthz completion line
    // (matched by reqId; it carries no url), which also proves info-level access
    // logging is live in this app, so the absence below is not vacuous.
    const incoming = await capture.waitFor('healthz incoming request', (l) =>
      l['msg'] === 'incoming request' && (l['req'] as { url?: unknown } | undefined)?.url === '/healthz')
    await capture.waitFor('healthz request completed', (l) => l['msg'] === 'request completed' && l['reqId'] === incoming['reqId'])
    const logs = capture.raw.join('\n')
    expect(logs).toContain('/healthz')
    expect(logs).not.toContain(address)
  })

  it('refuses a provisioning upgrade with 503 once the registry is full, and accepts again when a slot frees (ticket MSGR-11.4-SERVER)', async () => {
    const provisioning = new ProvisioningRegistry({ maxWaiting: 2 })
    // A per-IP budget far above the test's needs, so only the registry cap can refuse.
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool: idlePool }, provisioning })
    const port = await listen(app)
    const a = await provisioningSocket(port)
    await provisioningSocket(port)
    const refused = await connectRaw(port, '/v1/provisioning/address')
    expect(refused).toMatchObject({ kind: 'refused', status: 503 })
    if (refused.kind !== 'refused') throw new Error('expected a refused handshake')
    expect(JSON.parse(refused.body)).toMatchObject({ error: { code: 'UNAVAILABLE' } })
    expect(provisioning.size).toBe(2)
    // deliver() forgets the address synchronously, so the slot is free at once.
    expect(provisioning.deliver(a.address, JSON.stringify(envelope()))).toBe(true)
    expect(provisioning.size).toBe(1)
    const d = await provisioningSocket(port)
    expect(d.address).toMatch(ADDRESS)
    expect(provisioning.size).toBe(2)
  })

  it('destroys a socket handed to accept() past capacity without registering it', async () => {
    const provisioning = new ProvisioningRegistry({ maxWaiting: 0 })
    expect(provisioning.hasCapacity()).toBe(false)
    const socket = new PassThrough()
    provisioning.accept(new IncomingMessage(new Socket()), socket, Buffer.alloc(0))
    expect(socket.destroyed).toBe(true)
    expect(provisioning.size).toBe(0)
    await provisioning.close()
  })

  it.each([
    ['a missing ciphertext', { ephemeralPublicKey: envelope().ephemeralPublicKey, nonce: envelope().nonce }],
    ['an unknown key', { ...envelope(), linkCode: 'x' }],
    ['a 32-byte ephemeral key', { ...envelope(), ephemeralPublicKey: randomBytes(32).toString('base64') }],
    ['a 16-byte nonce', { ...envelope(), nonce: randomBytes(16).toString('base64') }],
    ['a ciphertext shorter than its tag', { ...envelope(), ciphertext: randomBytes(8).toString('base64') }],
    ['a non-base64 ciphertext', { ...envelope(), ciphertext: '!'.repeat(64) }],
  ])('rejects %s with 400 before auth', async (_what, payload) => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: `/v1/provisioning/${'A'.repeat(22)}`, payload })
    expect(res.statusCode).toBe(400)
  })

  it('rejects a malformed address with 400 before auth', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({ method: 'PUT', url: '/v1/provisioning/short', payload: envelope() })
    expect(res.statusCode).toBe(400)
  })

  it('refuses a body over 16 KiB with 413', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const res = await app.inject({
      method: 'PUT',
      url: `/v1/provisioning/${'A'.repeat(22)}`,
      payload: envelope(MAX_PROVISIONING_BODY_BYTES),
    })
    expect(res.statusCode).toBe(413)
  })

  it('redacts every envelope field from log lines', async () => {
    const capture = new LogCapture()
    app = buildApp(testConfig(), { logStream: capture })
    const sent = envelope()
    app.log.warn({ body: sent }, 'redaction probe')
    const line = await capture.waitFor('redaction probe', (l) => l['msg'] === 'redaction probe')
    expect(line['body']).toEqual({ ephemeralPublicKey: '[Redacted]', nonce: '[Redacted]', ciphertext: '[Redacted]' })
    expect(capture.raw.join('\n')).not.toContain(sent.ciphertext)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_provisioning'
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

  async function primary(): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    await pool.query(
      'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, 1, $2, 1)',
      [aci, passwordHash],
    )
    return aci
  }

  it('AC1: the socket receives exactly the envelope the phone relays, and the server stores and logs none of it', async () => {
    const aci = await primary()
    const capture = new LogCapture()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: capture, accounts: { pool } })
    const port = await listen(app)
    const { client, address } = await provisioningSocket(port)

    const sent = envelope()
    const put = await app.inject({
      method: 'PUT',
      url: `/v1/provisioning/${address}`,
      payload: sent,
      headers: { authorization: basic(aci, 1, PASSWORD) },
    })
    expect(put.statusCode).toBe(204)
    const frames = await client.waitForFrames(2)
    expect(frames[1]).toBe(JSON.stringify(sent))
    expect(JSON.parse(frames[1] ?? '{}')).toEqual(sent)
    expect((await client.waitForClose()).code).toBe(CLOSE_PROVISIONED)

    // Nothing of it is anywhere in the database: no envelope, no link code, no address.
    const dump = await pool.query<{ t: string }>(
      `SELECT string_agg(t::text, ' ') AS t FROM (
         SELECT row_to_json(m)::text AS t FROM messages m
         UNION ALL SELECT row_to_json(l)::text FROM link_codes l
       ) rows`,
    )
    const stored = dump.rows[0]?.t ?? ''
    expect(stored).not.toContain(address)
    expect(stored).not.toContain(Buffer.from(sent.ciphertext, 'base64').toString('hex'))
    await app.close()
    app = undefined
    const logs = capture.raw.join('\n')
    expect(logs).not.toContain(sent.ciphertext)
    expect(logs).not.toContain(sent.ephemeralPublicKey)
    expect(logs).not.toContain(address)
  })

  it('answers 404 for an address nobody waits at, including one already provisioned', async () => {
    const aci = await primary()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: new LogCapture(), accounts: { pool } })
    const port = await listen(app)
    const { client, address } = await provisioningSocket(port)
    const authorization = basic(aci, 1, PASSWORD)
    expect((await app.inject({ method: 'PUT', url: `/v1/provisioning/${address}`, payload: envelope(), headers: { authorization } })).statusCode).toBe(204)
    await client.waitForClose()
    const again = await app.inject({ method: 'PUT', url: `/v1/provisioning/${address}`, payload: envelope(), headers: { authorization } })
    expect(again.statusCode).toBe(404)
    expect(again.json()).toMatchObject({ error: { code: 'PROVISIONING_ADDRESS_NOT_FOUND' } })
  })
})
