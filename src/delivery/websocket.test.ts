import { randomBytes, randomUUID } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import { WebSocket } from 'ws'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { hashCode } from '../crypto/code-hash.js'
import { runMigrations } from '../db/migrate.js'
import type { DeleteResult, DeliveredEnvelope, PendingPage } from '../messages/message-store.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { DeliveryMetrics, MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { TEST_ENV, announceDbSkip, resetSchema, scratchPool, testConfig, testDbUrl } from '../testing/fixtures.js'
import { CLOSE_ACCOUNT_DELETED, CLOSE_REPLACED, ConnectionRegistry, MAX_IN_FLIGHT, UNLINKED_DEVICE_TOMBSTONE_MS, installWebsocketDelivery } from './websocket.js'

const DB_SUITE = 'websocket delivery (database: MSGR_TEST_DATABASE_URL)'
announceDbSkip(DB_SUITE)

const PASSWORD = 'device-password-0123456789abcdef'

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** Reject with a named error after ms, so a missing signal fails loudly instead of hanging the suite. */
function within<T>(what: string, ms: number, promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** A ws client that queues every frame and lets a test await the next one, the close, or the handshake. */
class TestClient {
  readonly frames: DeliveredEnvelope[] = []
  readonly closed: Promise<{ code: number }>
  private waiters: Array<{ count: number, resolve: () => void }> = []

  constructor(readonly socket: WebSocket) {
    socket.on('message', (data) => {
      this.frames.push(JSON.parse(String(data)) as DeliveredEnvelope)
      this.waiters = this.waiters.filter((w) => {
        if (this.frames.length < w.count) return true
        w.resolve()
        return false
      })
    })
    this.closed = new Promise((resolve) => {
      socket.on('close', (code) => resolve({ code }))
    })
  }

  /** Resolve once count frames in total have arrived. */
  async waitForFrames(count: number, ms = 5000): Promise<DeliveredEnvelope[]> {
    if (this.frames.length < count) {
      await within(`${count} frames (have ${this.frames.length})`, ms, new Promise<void>((resolve) => {
        this.waiters.push({ count, resolve })
      }))
    }
    return this.frames.slice(0, count)
  }

  ack(guid: string): void {
    this.socket.send(JSON.stringify({ ack: guid }))
  }

  close(): Promise<{ code: number }> {
    this.socket.close()
    return within('client close', 5000, this.closed)
  }
}

type Handshake = { kind: 'open', client: TestClient } | { kind: 'refused', status: number, body: string } | { kind: 'error', error: Error }

/** Open a socket and resolve with how the handshake ended. */
function connect(port: number, authorization: string | undefined, path = '/v1/websocket', options: { autoPong?: boolean } = {}): Promise<Handshake> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`, {
    ...(authorization === undefined ? {} : { headers: { authorization } }),
    ...(options.autoPong === undefined ? {} : { autoPong: options.autoPong }),
  })
  // Built before 'open' so no frame sent right after the handshake is missed.
  const client = new TestClient(socket)
  return within(`handshake on ${path}`, 5000, new Promise<Handshake>((resolve) => {
    socket.once('open', () => resolve({ kind: 'open', client }))
    socket.once('unexpected-response', (_req, res) => {
      let body = ''
      res.on('data', (chunk: Buffer) => {
        body += chunk.toString()
      })
      res.on('end', () => resolve({ kind: 'refused', status: res.statusCode ?? 0, body }))
    })
    // on, not once: a refused handshake can error again as it is torn down, and an unheard 'error' throws.
    socket.on('error', (error) => resolve({ kind: 'error', error }))
  }))
}

async function open(port: number, authorization: string, options: { autoPong?: boolean } = {}): Promise<TestClient> {
  const result = await connect(port, authorization, '/v1/websocket', options)
  if (result.kind !== 'open') throw new Error(`expected the upgrade to succeed, got ${JSON.stringify(result)}`)
  return result.client
}

async function listen(app: FastifyInstance): Promise<number> {
  await app.listen({ port: 0, host: '127.0.0.1' })
  return (app.server.address() as AddressInfo).port
}

let app: FastifyInstance | undefined
const clients: TestClient[] = []

afterEach(async () => {
  for (const client of clients.splice(0)) client.socket.terminate()
  await app?.close()
  app = undefined
})

describe('websocket upgrade: path, query and auth before any database work (no database)', () => {
  let idlePool: Pool
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  async function idleApp(capture = new LogCapture()): Promise<number> {
    app = buildApp(testConfig(), { logStream: capture, accounts: { pool: idlePool } })
    return listen(app)
  }

  it.each([
    ['no authorization header', undefined],
    ['a non-Basic authorization header', 'Bearer abc'],
    ['a Basic credential with no device id', `Basic ${Buffer.from(`${aci}:pw`).toString('base64')}`],
  ])('answers %s with the same detail-free 401 and never upgrades', async (_what, authorization) => {
    const port = await idleApp()
    for (const path of ['/v1/websocket', '/websocket']) {
      const result = await connect(port, authorization, path)
      expect(result.kind).toBe('refused')
      if (result.kind !== 'refused') return
      expect(result.status).toBe(401)
      expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'UNAUTHORIZED', message: 'invalid credentials' } })
    }
  })

  it('answers another path with 404 and a query string with 400, without upgrading', async () => {
    const port = await idleApp()
    expect(await connect(port, basic(aci, 1, PASSWORD), '/v1/messages')).toMatchObject({ kind: 'refused', status: 404 })
    expect(await connect(port, basic(aci, 1, PASSWORD), '/v1/websocket?x=1')).toMatchObject({ kind: 'refused', status: 400 })
  })

  it('never logs the authorization header of a refused upgrade', async () => {
    const capture = new LogCapture()
    const port = await idleApp(capture)
    const secret = 'Bearer never-log-this-token'
    expect(await connect(port, secret)).toMatchObject({ kind: 'refused', status: 401 })
    expect(capture.raw.join('\n')).not.toContain('never-log-this-token')
  })

  it('throttles upgrades per IP before any password work (429)', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '2' }), { logStream: new LogCapture(), accounts: { pool: idlePool, now: () => 0 } })
    const port = await listen(app)
    expect(await connect(port, undefined)).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connect(port, undefined)).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connect(port, undefined)).toMatchObject({ kind: 'refused', status: 429 })
  })

  it('does not accept upgrades on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const port = await listen(app)
    expect((await connect(port, basic(aci, 1, PASSWORD))).kind).not.toBe('open')
  })

  it('routes the provisioning path past auth (MSGR-7.1) while the delivery path still demands a credential', async () => {
    const port = await idleApp()
    const provisioning = await connect(port, undefined, '/v1/provisioning/address')
    expect(provisioning.kind).toBe('open')
    if (provisioning.kind === 'open') clients.push(provisioning.client)
    expect(await connect(port, undefined, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connect(port, undefined, '/v1/provisioning/address/extra')).toMatchObject({ kind: 'refused', status: 404 })
  })
})

describe('ConnectionRegistry.closeDevice (MSGR-7.1)', () => {
  it('is false and closes nothing for a device without a live socket', () => {
    const registry = new ConnectionRegistry()
    expect(registry.closeDevice('7c3f2a0e-1b2c-4d5e-8f90-123456789abc', 2, 4403, 'device unlinked')).toBe(false)
    expect(registry.size).toBe(0)
  })

  // The idle sweep calls closeDevice once per swept device, so a purge that
  // walks every tombstone makes one sweep O(N^2) (ticket MSGR-11.4-SERVER).
  const SWEPT_ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const key = (deviceId: number): string => `${SWEPT_ACI}.${deviceId}`

  /** Swap the registry's private tombstone map for one that counts the entries its purge walks. */
  function instrument(registry: ConnectionRegistry): CountingMap {
    const counting = new CountingMap()
    Object.defineProperty(registry, 'unlinked', { value: counting })
    return counting
  }

  it('purges expired tombstones without walking the live ones (amortized O(1) per call)', () => {
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    for (let deviceId = 1; deviceId <= 1000; deviceId += 1) registry.closeDevice(SWEPT_ACI, deviceId, 4403)
    expect(tombstones.size).toBe(1000)
    tombstones.visited = 0
    registry.closeDevice(SWEPT_ACI, 1001, 4403)
    expect(tombstones.visited).toBeLessThanOrEqual(1)
    expect(tombstones.size).toBe(1001)
  })

  it('still purges every expired tombstone, so the map stays bounded', () => {
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    registry.closeDevice(SWEPT_ACI, 2, 4403)
    t = UNLINKED_DEVICE_TOMBSTONE_MS + 1
    registry.closeDevice(SWEPT_ACI, 3, 4403)
    expect([...tombstones.keys()]).toEqual([key(3)])
  })

  it('moves a re-unlinked device to the tail, so an earlier-expiring tombstone behind it is still purged', () => {
    const ttl = UNLINKED_DEVICE_TOMBSTONE_MS
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    t = ttl / 2
    registry.closeDevice(SWEPT_ACI, 2, 4403)
    t = (ttl * 2) / 3
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    // Device 2 expired at 1.5 ttl; device 1's second tombstone lives until ~1.67 ttl.
    t = ttl * 1.6
    registry.closeDevice(SWEPT_ACI, 3, 4403)
    expect([...tombstones.keys()]).toEqual([key(1), key(3)])
  })
})

/** A Map that counts the entries iteration yields, so a test can pin how much of it a purge walks. */
class CountingMap extends Map<string, { seq: number, code: number, reason: string, expires: number }> {
  visited = 0

  override *[Symbol.iterator](): MapIterator<[string, { seq: number, code: number, reason: string, expires: number }]> {
    for (const entry of super.entries()) {
      this.visited += 1
      yield entry
    }
  }

  override entries(): MapIterator<[string, { seq: number, code: number, reason: string, expires: number }]> {
    return this[Symbol.iterator]()
  }
}

/** A mailbox fake: listPending can be held open, and every call is recorded. */
class FakeMessages {
  readonly pending: DeliveredEnvelope[] = []
  readonly listCalls: Array<{ limit: number, exclude: readonly string[] }> = []
  readonly deleted: string[] = []
  /** When set, deleteByGuid rejects (a Postgres blip during an ack). */
  failDeletes = false
  private gate: Promise<void> | undefined
  private listWaiters: Array<{ count: number, resolve: () => void }> = []

  /** Hold every listPending call until the returned release() runs. */
  hold(): () => void {
    let release: () => void = () => undefined
    this.gate = new Promise((resolve) => {
      release = () => {
        this.gate = undefined
        resolve()
      }
    })
    return release
  }

  /** Resolve once listPending has been called count times in total. */
  waitForListCalls(count: number): Promise<void> {
    if (this.listCalls.length >= count) return Promise.resolve()
    return within(`${count} listPending calls (have ${this.listCalls.length})`, 5000, new Promise((resolve) => {
      this.listWaiters.push({ count, resolve })
    }))
  }

  async listPending(_aci: string, _deviceId: number, limit: number, exclude: readonly string[] = []): Promise<PendingPage> {
    this.listCalls.push({ limit, exclude: [...exclude] })
    this.listWaiters = this.listWaiters.filter((w) => {
      if (this.listCalls.length < w.count) return true
      w.resolve()
      return false
    })
    // Snapshot first, like a query whose snapshot predates a later commit: mail added
    // while the call is held is only seen by the NEXT call.
    const rows = this.pending.filter((m) => !exclude.includes(m.guid))
    const gate = this.gate
    if (gate !== undefined) await gate
    return { messages: rows.slice(0, limit), more: rows.length > limit }
  }

  async deleteByGuid(guid: string): Promise<DeleteResult> {
    if (this.failDeletes) throw new Error('connection terminated unexpectedly')
    const at = this.pending.findIndex((m) => m.guid === guid)
    if (at < 0) return { kind: 'not-found' }
    this.pending.splice(at, 1)
    this.deleted.push(guid)
    return { kind: 'deleted' }
  }

  add(): DeliveredEnvelope {
    const envelope: DeliveredEnvelope = {
      guid: randomUUID(),
      type: 'ciphertext',
      sourceAci: randomUUID(),
      sourceDeviceId: 1,
      timestamp: 1_700_000_000_000 + this.pending.length,
      content: randomBytes(8).toString('base64'),
    }
    this.pending.push(envelope)
    return envelope
  }
}

describe('websocket delivery loop against a fake mailbox (no database)', () => {
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  let messages: FakeMessages
  let mailbox: MailboxNotifier
  let metrics: DeliveryMetrics
  let connections: ConnectionRegistry
  let capture: LogCapture

  async function fakeApp(heartbeatMs?: number, beforeVerify?: () => Promise<void>): Promise<number> {
    messages = new FakeMessages()
    mailbox = new MailboxNotifier()
    metrics = new DeliveryMetrics(new MetricsRegistry())
    connections = new ConnectionRegistry()
    capture = new LogCapture()
    app = Fastify({ logger: { level: 'debug', stream: capture } })
    installWebsocketDelivery(app, {
      messages,
      mailbox,
      metrics,
      connections,
      verifier: {
        verifyDevice: async (_aci, _deviceId, password) => {
          await beforeVerify?.()
          return password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }
        },
        touchLastSeen: async () => true,
      },
      rateLimitPerMin: 100_000,
      trustedProxyHops: 1,
      ...(heartbeatMs === undefined ? {} : { heartbeatMs }),
    })
    return listen(app)
  }

  function track(client: TestClient): TestClient {
    clients.push(client)
    return client
  }

  it('closeAccount closes every device socket of that account with 4401 and leaves other accounts connected', async () => {
    const port = await fakeApp()
    const other = '0d4e5f60-7182-4394-a5b6-c7d8e9f0a1b2'
    const one = track(await open(port, basic(aci, 1, PASSWORD)))
    const two = track(await open(port, basic(aci, 2, PASSWORD)))
    const bystander = track(await open(port, basic(other, 1, PASSWORD)))
    await capture.waitFor('three sockets registered', () => connections.size === 3)

    // Upper case on purpose: acis are keyed lowercase, so the match must not depend on the caller's casing.
    connections.closeAccount(aci.toUpperCase(), CLOSE_ACCOUNT_DELETED, 'account deleted')
    expect(connections.has(aci, 1)).toBe(false)
    expect(connections.has(aci, 2)).toBe(false)
    expect(connections.has(other, 1)).toBe(true)
    expect((await within('device 1 close', 5000, one.closed)).code).toBe(CLOSE_ACCOUNT_DELETED)
    expect((await within('device 2 close', 5000, two.closed)).code).toBe(CLOSE_ACCOUNT_DELETED)
    expect(bystander.socket.readyState).toBe(WebSocket.OPEN)
  })

  it('an upgrade already past auth when the account is deleted is closed with 4401 instead of registering', async () => {
    // Hold the upgrade inside device auth (its credential read predates the deletion), delete, then let it finish.
    let entered!: () => void
    const inAuth = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const port = await fakeApp(undefined, async () => {
      entered()
      await released
    })
    const pending = connect(port, basic(aci, 2, PASSWORD))
    await within('upgrade enters device auth', 5000, inAuth)

    connections.closeAccount(aci, CLOSE_ACCOUNT_DELETED, 'account deleted')
    release()

    const result = await pending
    if (result.kind !== 'open') throw new Error(`expected the upgrade to complete, got ${JSON.stringify(result)}`)
    track(result.client)
    expect((await within('late socket close', 5000, result.client.closed)).code).toBe(CLOSE_ACCOUNT_DELETED)
    expect(connections.has(aci, 2)).toBe(false)
    expect(connections.size).toBe(0)
  })

  it('an upgrade already past auth when its device is unlinked is closed with 4403 instead of registering (MSGR-7.1)', async () => {
    // Hold the upgrade inside device auth (its credential read predates the unlink), unlink, then let it finish.
    let entered!: () => void
    const inAuth = new Promise<void>((resolve) => {
      entered = resolve
    })
    let release!: () => void
    const released = new Promise<void>((resolve) => {
      release = resolve
    })
    const port = await fakeApp(undefined, async () => {
      entered()
      await released
    })
    const pending = connect(port, basic(aci, 2, PASSWORD))
    await within('upgrade enters device auth', 5000, inAuth)

    // No live socket yet, so nothing is closed now; the unlink must still refuse the late socket.
    expect(connections.closeDevice(aci, 2, 4403, 'device unlinked')).toBe(false)
    release()

    const result = await pending
    if (result.kind !== 'open') throw new Error(`expected the upgrade to complete, got ${JSON.stringify(result)}`)
    track(result.client)
    expect((await within('late socket close', 5000, result.client.closed)).code).toBe(4403)
    expect(connections.has(aci, 2)).toBe(false)
    expect(connections.size).toBe(0)
  })

  it('an upgrade that starts after an unlink (a relinked device reusing the id) registers (MSGR-7.1)', async () => {
    const port = await fakeApp()
    expect(connections.closeDevice(aci, 2, 4403, 'device unlinked')).toBe(false)
    const relinked = track(await open(port, basic(aci, 2, PASSWORD)))
    await capture.waitFor('the relinked device registered', () => connections.has(aci, 2))
    expect(relinked.socket.readyState).toBe(WebSocket.OPEN)
  })

  it('pauses at MAX_IN_FLIGHT unacked frames and resumes one frame per ack', async () => {
    const port = await fakeApp()
    const all = Array.from({ length: MAX_IN_FLIGHT + 5 }, () => messages.add())
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    const first = await client.waitForFrames(MAX_IN_FLIGHT)
    expect(first.map((f) => f.guid)).toEqual(all.slice(0, MAX_IN_FLIGHT).map((m) => m.guid))
    // The burst is sent in one synchronous loop, so by now every frame it held has been counted.
    expect(metrics.pushed.value).toBe(MAX_IN_FLIGHT)

    // New mail while paused must not exceed the cap either.
    // A paused drain returns before any await, so the effect (no read) is already observable.
    messages.add()
    mailbox.notify(aci, 1)
    expect(messages.listCalls).toHaveLength(1)
    client.ack(all[0]?.guid ?? '')
    const next = await client.waitForFrames(MAX_IN_FLIGHT + 1)
    expect(next[MAX_IN_FLIGHT]?.guid).toBe(all[MAX_IN_FLIGHT]?.guid)
    await capture.waitFor('ack processed', (l) => l['msg'] === 'websocket ack processed')
    expect(metrics.pushed.value).toBe(MAX_IN_FLIGHT + 1)
    expect(metrics.acked.value).toBe(1)
  })

  it('reads the mailbox once more when a notify lands mid-drain, without a second interleaved drain', async () => {
    const port = await fakeApp()
    messages.add()
    const release = messages.hold()
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    await messages.waitForListCalls(1)
    const late = messages.add()
    mailbox.notify(aci, 1)
    mailbox.notify(aci, 1)
    // Still one call: the drain is held, and the notifies only asked it to rerun.
    expect(messages.listCalls).toHaveLength(1)
    release()
    const frames = await client.waitForFrames(2)
    expect(frames[1]?.guid).toBe(late.guid)
    await messages.waitForListCalls(2)
    // The rerun excluded the first, in-flight frame rather than sending it twice.
    expect(messages.listCalls[1]?.exclude).toEqual([frames[0]?.guid])
    expect(metrics.pushed.value).toBe(2)
  })

  it('closeDevice closes only that device\'s socket with the given code and stops its delivery (MSGR-7.1 unlink)', async () => {
    const port = await fakeApp()
    const linked = track(await open(port, basic(aci, 2, PASSWORD)))
    const primary = track(await open(port, basic(aci, 1, PASSWORD)))
    await messages.waitForListCalls(2)
    expect(connections.closeDevice(aci, 2, 4403, 'device unlinked')).toBe(true)
    expect((await within('the unlinked socket to close', 5000, linked.closed)).code).toBe(4403)
    expect(connections.has(aci, 2)).toBe(false)
    expect(connections.has(aci, 1)).toBe(true)
    // A stopped connection no longer drains on notify: only the primary's read follows.
    messages.add()
    mailbox.notify(aci, 2)
    mailbox.notify(aci, 1)
    await primary.waitForFrames(1)
    expect(messages.listCalls).toHaveLength(3)
  })

  it('ignores a malformed frame and keeps delivering; an ack of an unknown guid still frees its slot', async () => {
    const port = await fakeApp()
    const one = messages.add()
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    await client.waitForFrames(1)
    client.socket.send('not json')
    client.socket.send(JSON.stringify({ ack: one.guid, extra: 1 }))
    await capture.waitFor('two ignored frames', (l) => l['msg'] === 'ignored a websocket frame that is not {ack: guid}')
    client.ack(randomUUID())
    await capture.waitFor('unknown ack', (l) => l['msg'] === 'websocket ack processed' && l['deleted'] === false)
    client.ack(one.guid)
    await capture.waitFor('real ack', (l) => l['msg'] === 'websocket ack processed' && l['deleted'] === true)
    expect(messages.deleted).toEqual([one.guid])
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    expect(capture.raw.join('\n')).not.toContain(one.content)
  })

  it('closes the socket with 1011 when an ack cannot be deleted, so a failed ack never pins an in-flight slot', async () => {
    const port = await fakeApp()
    const one = messages.add()
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    await client.waitForFrames(1)
    messages.failDeletes = true
    client.ack(one.guid)
    // The reconnect re-drains from the database, so closing is the recovery path (as for a failed drain).
    const { code } = await within('socket closed after a failed ack', 5000, client.closed)
    expect(code).toBe(1011)
    expect(messages.pending.map((m) => m.guid)).toEqual([one.guid])
  })

  it('terminates a socket after 2 missed pongs', async () => {
    const port = await fakeApp(20)
    const client = track(await open(port, basic(aci, 1, PASSWORD), { autoPong: false }))
    expect(connections.has(aci, 1)).toBe(true)
    const { code } = await within('heartbeat termination', 5000, client.closed)
    expect(code).toBe(1006)
    await capture.waitFor('missed-pong log', (l) => l['msg'] === 'websocket missed pongs; terminating')
  })

  it('keeps a socket that answers pings alive across several heartbeats', async () => {
    const port = await fakeApp(20)
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    let pings = 0
    await within('5 server pings', 5000, new Promise<void>((resolve) => {
      client.socket.on('ping', () => {
        pings += 1
        if (pings === 5) resolve()
      })
    }))
    expect(client.socket.readyState).toBe(WebSocket.OPEN)
    expect(connections.has(aci, 1)).toBe(true)
  })

  it('closes live sockets when the app closes, so app.close() never hangs', async () => {
    const port = await fakeApp()
    const client = track(await open(port, basic(aci, 1, PASSWORD)))
    await within('app.close()', 5000, app?.close() ?? Promise.resolve())
    app = undefined
    await within('client sees the close', 5000, client.closed)
    expect(mailbox.listenerCount(aci, 1)).toBe(0)
  })
})

describe.skipIf(testDbUrl === undefined)(DB_SUITE, () => {
  const schema = 'msgr_test_delivery_ws'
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

  async function account(devices: Record<number, number>): Promise<string> {
    const aci = randomUUID()
    await pool.query('INSERT INTO accounts (aci, number_hash) VALUES ($1, $2)', [aci, randomBytes(32)])
    for (const [deviceId, registrationId] of Object.entries(devices)) {
      await pool.query(
        'INSERT INTO devices (aci, device_id, password_hash, registration_id) VALUES ($1, $2, $3, $4)',
        [aci, Number(deviceId), passwordHash, registrationId],
      )
    }
    return aci
  }

  interface Harness {
    port: number
    capture: LogCapture
    metrics: MetricsRegistry
    connections: ConnectionRegistry
  }

  async function realApp(): Promise<Harness> {
    const capture = new LogCapture()
    const metrics = new MetricsRegistry()
    const connections = new ConnectionRegistry()
    const t = Date.now()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), {
      logStream: capture,
      logLevel: 'debug',
      accounts: { pool, now: () => t },
      mailbox: new MailboxNotifier(),
      metrics,
      connections,
    })
    return { port: await listen(app), capture, metrics, connections }
  }

  /** PUT one single-envelope batch from sender device 1 to recipient device 1. */
  async function submit(sender: string, recipient: string, registrationId: number): Promise<string> {
    const content = randomBytes(32).toString('base64')
    const res = await app?.inject({
      method: 'PUT',
      url: `/v1/messages/${recipient}`,
      headers: { authorization: basic(sender, 1, PASSWORD) },
      payload: { timestamp: 1_700_000_000_123, messages: [{ destinationDeviceId: 1, destinationRegistrationId: registrationId, type: 'ciphertext', content }] },
    })
    expect(res?.statusCode).toBe(200)
    return content
  }

  function counter(metrics: MetricsRegistry, name: string): number {
    return metrics.counter(name, '').value
  }

  it('AC1: three pending envelopes arrive in server-timestamp order; after acking two, a reconnect delivers exactly the unacked one', async () => {
    const h = await realApp()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const contents = [await submit(sender, recipient, 101), await submit(sender, recipient, 101), await submit(sender, recipient, 101)]
    const { rows: ordered } = await pool.query<{ guid: string }>(
      'SELECT guid FROM messages WHERE destination_aci = $1 ORDER BY server_timestamp',
      [recipient],
    )

    const first = track(await open(h.port, basic(recipient, 1, PASSWORD)))
    const frames = await first.waitForFrames(3)
    expect(frames.map((f) => f.guid)).toEqual(ordered.map((r) => r.guid))
    expect(frames.map((f) => f.content)).toEqual(contents)
    expect(frames[0]).toEqual({
      guid: ordered[0]?.guid,
      type: 'ciphertext',
      sourceAci: sender,
      sourceDeviceId: 1,
      timestamp: 1_700_000_000_123,
      content: contents[0],
    })

    first.ack(frames[0]?.guid ?? '')
    first.ack(frames[1]?.guid ?? '')
    await h.capture.waitFor('two processed acks', () => h.capture.lines().filter((l) => l['msg'] === 'websocket ack processed' && l['deleted'] === true).length === 2)
    await first.close()

    const second = track(await open(h.port, basic(recipient, 1, PASSWORD)))
    const again = await second.waitForFrames(1)
    expect(again[0]?.guid).toBe(frames[2]?.guid)
    // "Exactly": the next frame after the re-delivered one is a brand-new envelope, so nothing else was queued.
    const fresh = await submit(sender, recipient, 101)
    const next = await second.waitForFrames(2)
    expect(next[1]?.content).toBe(fresh)
    expect(counter(h.metrics, 'msgr_envelopes_pushed_total')).toBe(5)
    expect(counter(h.metrics, 'msgr_envelopes_acked_total')).toBe(2)
    expect(counter(h.metrics, 'msgr_envelopes_redelivered_total')).toBe(1)
    expect(h.capture.raw.join('\n')).not.toContain(contents[2])
  })

  it('AC2: a connected recipient receives the frame within 500 ms of a sender batch submit', async () => {
    const h = await realApp()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const client = track(await open(h.port, basic(recipient, 1, PASSWORD)))
    const frame = client.waitForFrames(1, 500)
    const content = await submit(sender, recipient, 101)
    const [received] = await frame
    expect(received?.content).toBe(content)
  })

  it('AC3: a second connection for the same device closes the first with 4409 and receives subsequent envelopes', async () => {
    const h = await realApp()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101 })
    const first = track(await open(h.port, basic(recipient, 1, PASSWORD)))
    const second = track(await open(h.port, basic(recipient, 1, PASSWORD)))
    const { code } = await within('first socket closed', 5000, first.closed)
    expect(code).toBe(CLOSE_REPLACED)
    expect(h.connections.has(recipient, 1)).toBe(true)
    expect(h.connections.size).toBe(1)

    const content = await submit(sender, recipient, 101)
    const [received] = await second.waitForFrames(1)
    expect(received?.content).toBe(content)
    expect(first.frames).toEqual([])
  })

  it('AC4: an upgrade with a wrong password is answered 401 and never upgrades', async () => {
    const h = await realApp()
    const recipient = await account({ 1: 101 })
    const result = await connect(h.port, basic(recipient, 1, 'wrong-password'))
    expect(result.kind).toBe('refused')
    if (result.kind !== 'refused') return
    expect(result.status).toBe(401)
    expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'UNAUTHORIZED', message: 'invalid credentials' } })
    expect(h.connections.has(recipient, 1)).toBe(false)
    // An unknown device answers the very same way.
    expect(await connect(h.port, basic(recipient, 2, PASSWORD))).toMatchObject({ kind: 'refused', status: 401 })
    expect(h.capture.raw.join('\n')).not.toContain('wrong-password')
  })

  it('accepts the same credential on /websocket (the edge proxy path)', async () => {
    const h = await realApp()
    const recipient = await account({ 1: 101 })
    const result = await connect(h.port, basic(recipient, 1, PASSWORD), '/websocket')
    expect(result.kind).toBe('open')
    if (result.kind === 'open') track(result.client)
  })

  it('never delivers one device\'s envelope to another device of the same account', async () => {
    const h = await realApp()
    const sender = await account({ 1: 11 })
    const recipient = await account({ 1: 101, 2: 102 })
    const res = await app?.inject({
      method: 'PUT',
      url: `/v1/messages/${recipient}`,
      headers: { authorization: basic(sender, 1, PASSWORD) },
      payload: {
        timestamp: 1,
        messages: [
          { destinationDeviceId: 1, destinationRegistrationId: 101, type: 'ciphertext', content: 'AAAA' },
          { destinationDeviceId: 2, destinationRegistrationId: 102, type: 'ciphertext', content: 'BBBB' },
        ],
      },
    })
    expect(res?.statusCode).toBe(200)
    const two = track(await open(h.port, basic(recipient, 2, PASSWORD)))
    const [frame] = await two.waitForFrames(1)
    expect(frame?.content).toBe('BBBB')
    // A device-1 ack attempt from device 2's socket deletes nothing.
    const { rows } = await pool.query<{ guid: string }>(
      'SELECT guid FROM messages WHERE destination_aci = $1 AND destination_device_id = 1',
      [recipient],
    )
    two.ack(rows[0]?.guid ?? '')
    await h.capture.waitFor('cross-device ack', (l) => l['msg'] === 'websocket ack processed' && l['deleted'] === false)
    const { rows: kept } = await pool.query('SELECT 1 FROM messages WHERE destination_aci = $1 AND destination_device_id = 1', [recipient])
    expect(kept).toHaveLength(1)
  })

  it('MSGR-2.10 AC4: DELETE /v1/accounts/me answers 204, then every socket of the account sees close 4401 (registry as buildApp wires it)', async () => {
    // No opts.connections, exactly as main.ts builds the app: the registry the
    // account route closes through must be buildApp's own, the one the upgrade
    // handler fills. A test injecting its own registry would pass even if the
    // route were wired to a different one.
    const capture = new LogCapture()
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '100000' }), { logStream: capture, accounts: { pool } })
    const port = await listen(app)
    const doomed = await account({ 1: 101, 2: 102 })
    const bystanderAci = await account({ 1: 201 })
    const one = track(await open(port, basic(doomed, 1, PASSWORD)))
    const two = track(await open(port, basic(doomed, 2, PASSWORD)))
    const bystander = track(await open(port, basic(bystanderAci, 1, PASSWORD)))
    await capture.waitFor('three sockets connected', () => capture.lines().filter((l) => l['msg'] === 'websocket connected').length === 3)

    const res = await fetch(`http://127.0.0.1:${port}/v1/accounts/me`, {
      method: 'DELETE',
      headers: { authorization: basic(doomed, 1, PASSWORD) },
    })
    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')
    expect((await within('device 1 sees the close', 5000, one.closed)).code).toBe(CLOSE_ACCOUNT_DELETED)
    expect((await within('device 2 sees the close', 5000, two.closed)).code).toBe(CLOSE_ACCOUNT_DELETED)
    expect(bystander.socket.readyState).toBe(WebSocket.OPEN)
    const { rows } = await pool.query('SELECT 1 FROM accounts WHERE aci = $1', [doomed])
    expect(rows).toEqual([])
  })

  function track(client: TestClient): TestClient {
    clients.push(client)
    return client
  }
})
