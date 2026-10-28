// MSGR-1.11-SERVER: the delivery socket enforces the same compatibility decision
// as the HTTP scope, on the real upgrade listener (installWebsocketDelivery),
// against a fake mailbox and verifier (no database). Assertions use the wire
// literals, not the policy module, so they went red before the gate existed: an
// incompatible upgrade then completed (101) and drained mail.
import { randomBytes, randomUUID } from 'node:crypto'
import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { CompatConfig } from '../config.js'
import { ConnectionRegistry, installWebsocketDelivery } from '../delivery/websocket.js'
import type { DeleteResult, DeliveredEnvelope, PendingPage } from '../messages/message-store.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { DeliveryMetrics, MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { compatVectorEnv, expectedBody, loadCompatVectors } from '../testing/compat-vectors.js'
import { testConfig } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'
import { connectRaw, listen } from '../testing/ws-client.js'
import type { RawClient, RawHandshake } from '../testing/ws-client.js'

const PASSWORD = 'device-password-0123456789abcdef'
const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const vectors = loadCompatVectors()
const POLICY: CompatConfig = vectors.policy

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

/** A mailbox holding one ciphertext envelope; records every read so a refused socket provably read nothing. */
class OneEnvelope {
  readonly reads: string[] = []
  readonly envelope: DeliveredEnvelope = {
    guid: randomUUID(),
    type: 'ciphertext',
    sourceAci: randomUUID(),
    sourceDeviceId: 1,
    timestamp: 1_700_000_000_000,
    content: randomBytes(16).toString('base64'),
  }

  async listPending(_aci: string, _deviceId: number, _limit: number, exclude: readonly string[] = []): Promise<PendingPage> {
    this.reads.push('listPending')
    return { messages: exclude.includes(this.envelope.guid) ? [] : [this.envelope], more: false }
  }

  async deleteByGuid(): Promise<DeleteResult> {
    this.reads.push('deleteByGuid')
    return { kind: 'deleted' }
  }
}

let app: FastifyInstance | undefined
const open: RawClient[] = []

afterEach(async () => {
  for (const client of open.splice(0)) client.socket.terminate()
  await app?.close()
  app = undefined
})

describe('delivery socket compatibility gate (fake mailbox, no database)', () => {
  let mailbox: OneEnvelope
  let capture: LogCapture

  async function fakeApp(): Promise<number> {
    mailbox = new OneEnvelope()
    capture = new LogCapture()
    app = Fastify({ logger: { level: 'debug', stream: capture } })
    installWebsocketDelivery(app, {
      messages: mailbox,
      mailbox: new MailboxNotifier(),
      metrics: new DeliveryMetrics(new MetricsRegistry()),
      connections: new ConnectionRegistry(),
      compat: POLICY,
      verifier: {
        verifyDevice: async (_aci, _deviceId, password) => (password === PASSWORD ? { kind: 'ok' } : { kind: 'unauthorized' }),
        touchLastSeen: async () => true,
      },
      rateLimitPerMin: 100_000,
      trustedProxyHops: 1,
    })
    return listen(app)
  }

  function opened(result: RawHandshake): RawClient {
    if (result.kind !== 'open') throw new Error(`expected the upgrade to succeed, got ${JSON.stringify(result)}`)
    open.push(result.client)
    return result.client
  }

  function refusedBody(result: RawHandshake): { status: number, body: string, requestId: string } {
    if (result.kind !== 'refused') throw new Error(`expected a refused upgrade, got ${result.kind}`)
    const requestId = (JSON.parse(result.body) as { error: { requestId: string } }).error.requestId
    return { status: result.status, body: result.body, requestId }
  }

  it('a declared compatible version upgrades and receives its ciphertext', async () => {
    const port = await fakeApp()
    const client = opened(await connectRaw(port, '/v1/websocket', basic(ACI, 1, PASSWORD), vectors.requests['compatible']?.headers))
    const [frame] = await client.waitForFrames(1)
    expect(JSON.parse(frame ?? '{}')).toEqual(mailbox.envelope)
  })

  it('a legacy mobile client (no x-msgr-protocol) keeps today\'s behavior on both socket paths', async () => {
    const port = await fakeApp()
    for (const path of ['/v1/websocket', '/websocket']) {
      const client = opened(await connectRaw(port, path, basic(ACI, 1, PASSWORD)))
      await client.waitForFrames(1)
    }
  })

  it.each(['belowMin', 'aboveMax'])('%s: refused with the retained 426 before the upgrade, and nothing is read', async (name) => {
    const port = await fakeApp()
    for (const path of ['/v1/websocket', '/websocket']) {
      const refused = refusedBody(await connectRaw(port, path, basic(ACI, 1, PASSWORD), vectors.requests[name]?.headers))
      expect(refused.status).toBe(426)
      expect(refused.body).toBe(JSON.stringify(expectedBody(vectors.responses.incompatible, refused.requestId)))
    }
    expect(mailbox.reads).toEqual([])
  })

  it.each(['malformedProtocol', 'malformedClient'] as const)('%s: refused with the retained 400, and nothing is read', async (name) => {
    const port = await fakeApp()
    const refused = refusedBody(await connectRaw(port, '/v1/websocket', basic(ACI, 1, PASSWORD), vectors.requests[name]?.headers))
    expect(refused.status).toBe(400)
    expect(refused.body).toBe(JSON.stringify(expectedBody(vectors.responses[name], refused.requestId)))
    expect(mailbox.reads).toEqual([])
  })

  it('a wrong credential with an incompatible version gets the one fixed 401, not the policy (auth first: no oracle)', async () => {
    const port = await fakeApp()
    for (const auth of [basic(ACI, 1, 'wrong-password'), undefined]) {
      const refused = refusedBody(await connectRaw(port, '/v1/websocket', auth, { 'x-msgr-protocol': '0' }))
      expect(refused.status).toBe(401)
      expect(refused.body).toBe(JSON.stringify(expectedBody(vectors.responses.unauthenticated, refused.requestId)))
    }
  })

  it('logs no credential, header value, policy URL or ciphertext for refused or served sockets', async () => {
    const port = await fakeApp()
    opened(await connectRaw(port, '/v1/websocket', basic(ACI, 1, PASSWORD), { 'x-msgr-protocol': '1', 'x-msgr-client': 'leak-canary-client/1.0' }))
    await connectRaw(port, '/v1/websocket', basic(ACI, 2, PASSWORD), { 'x-msgr-protocol': '7', 'x-msgr-client': 'leak-canary-client/2.0' })
    await capture.waitFor('the refusal line', (line) => line['msg'] === 'websocket refused by the compatibility policy')
    const logs = capture.raw.join('\n')
    for (const secret of [PASSWORD, basic(ACI, 1, PASSWORD), 'leak-canary-client', vectors.policy.updateUrl, mailbox.envelope.content]) {
      expect(logs).not.toContain(secret)
    }
  })
})

describe('delivery socket compatibility through buildApp (idle pool: never connects)', () => {
  let idlePool: Pool

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  it('an unauthenticated upgrade declaring an incompatible version is the plain 401 (no compat body)', async () => {
    app = buildApp(testConfig(compatVectorEnv()), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const port = await listen(app)
    const result = await connectRaw(port, '/v1/websocket', undefined, { 'x-msgr-protocol': '0' })
    expect(result).toMatchObject({ kind: 'refused', status: 401 })
    if (result.kind === 'refused') expect(result.body).not.toContain('compat')
  })

  it('the unauthenticated provisioning socket is deliberately not gated: it relays one linking envelope, never mail', async () => {
    app = buildApp(testConfig(compatVectorEnv()), { logStream: new LogCapture(), accounts: { pool: idlePool } })
    const port = await listen(app)
    const result = await connectRaw(port, '/v1/provisioning/address', undefined, { 'x-msgr-protocol': '0' })
    expect(result.kind).toBe('open')
    if (result.kind === 'open') open.push(result.client)
  })
})
