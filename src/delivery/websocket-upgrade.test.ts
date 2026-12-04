import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { connectRaw, listen } from '../testing/ws-client.js'
import type { RawClient } from '../testing/ws-client.js'

// Split from websocket.test.ts (file-size gate): the upgrade checks that run before any database work.

const PASSWORD = 'device-password-0123456789abcdef'

function basic(aci: string, deviceId: number, password: string): string {
  return `Basic ${Buffer.from(`${aci}.${deviceId}:${password}`).toString('base64')}`
}

let app: FastifyInstance | undefined
const clients: RawClient[] = []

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
      const result = await connectRaw(port, path, authorization)
      expect(result.kind).toBe('refused')
      if (result.kind !== 'refused') return
      expect(result.status).toBe(401)
      expect(JSON.parse(result.body)).toMatchObject({ error: { code: 'UNAUTHORIZED', message: 'invalid credentials' } })
    }
  })

  it('answers another path with 404 and a query string with 400, without upgrading', async () => {
    const port = await idleApp()
    expect(await connectRaw(port, '/v1/messages', basic(aci, 1, PASSWORD))).toMatchObject({ kind: 'refused', status: 404 })
    expect(await connectRaw(port, '/v1/websocket?x=1', basic(aci, 1, PASSWORD))).toMatchObject({ kind: 'refused', status: 400 })
  })

  it('never logs the authorization header of a refused upgrade', async () => {
    const capture = new LogCapture()
    const port = await idleApp(capture)
    const secret = 'Bearer never-log-this-token'
    expect(await connectRaw(port, '/v1/websocket', secret)).toMatchObject({ kind: 'refused', status: 401 })
    expect(capture.raw.join('\n')).not.toContain('never-log-this-token')
  })

  it('throttles upgrades per IP before any password work (429)', async () => {
    app = buildApp(testConfig({ RATE_LIMIT_PER_MIN: '2' }), { logStream: new LogCapture(), accounts: { pool: idlePool, now: () => 0 } })
    const port = await listen(app)
    expect(await connectRaw(port, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connectRaw(port, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connectRaw(port, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 429 })
  })

  it('does not accept upgrades on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    const port = await listen(app)
    expect((await connectRaw(port, '/v1/websocket', basic(aci, 1, PASSWORD))).kind).not.toBe('open')
  })

  it('routes the provisioning path past auth (MSGR-7.1) while the delivery path still demands a credential', async () => {
    const port = await idleApp()
    const provisioning = await connectRaw(port, '/v1/provisioning/address')
    expect(provisioning.kind).toBe('open')
    if (provisioning.kind === 'open') clients.push(provisioning.client)
    expect(await connectRaw(port, '/v1/websocket')).toMatchObject({ kind: 'refused', status: 401 })
    expect(await connectRaw(port, '/v1/provisioning/address/extra')).toMatchObject({ kind: 'refused', status: 404 })
  })
})
