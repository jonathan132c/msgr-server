import { randomBytes } from 'node:crypto'
import pg from 'pg'
import type { Pool } from 'pg'
import type { FastifyInstance } from 'fastify'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { MAX_CONTENT_BYTES, MESSAGES_BODY_LIMIT, wakeKindOf } from './routes.js'

// Split from routes.test.ts (file-size gate): wiring, auth and schema checks that run before any database work.

interface ErrorBody {
  error: { code: string, message: string, requestId: string }
}

interface Envelope {
  destinationDeviceId: number
  destinationRegistrationId: number
  type: string
  content: string
}

function envelope(destinationDeviceId: number, destinationRegistrationId: number, extra: Record<string, unknown> = {}): Envelope {
  return { destinationDeviceId, destinationRegistrationId, type: 'ciphertext', content: randomBytes(64).toString('base64'), ...extra }
}

function batch(messages: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { timestamp: 1_700_000_000_123, messages, ...extra }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('mailbox submission: wiring, auth and schema before any database work (no database)', () => {
  // Never connects: every request below is refused before a store call.
  let idlePool: Pool
  const aci = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const url = `/v1/messages/${aci}`

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers PUT /v1/messages/:aci behind device auth when accounts deps are given', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1)]) })).statusCode).toBe(401)
  })

  it('does not register it on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1)]) })).statusCode).toBe(404)
  })

  it.each([
    ['a top-level source field', batch([envelope(1, 1)], { source: aci })],
    ['a sourceAci field', batch([envelope(1, 1)], { sourceAci: aci })],
    ['a per-envelope sourceDeviceId field', batch([envelope(1, 1, { sourceDeviceId: 1 })])],
    ['an empty batch', batch([])],
    ['51 envelopes', batch(Array.from({ length: 51 }, (_, i) => envelope(i + 1, 1)))],
    ['a type outside the envelope vocabulary', batch([envelope(1, 1, { type: 'plaintext' })])],
    ['non-base64 content', batch([envelope(1, 1, { content: '!!not base64!!' })])],
    ['empty content', batch([envelope(1, 1, { content: '' })])],
    ['destinationDeviceId 0', batch([envelope(0, 1)])],
    ['a missing destinationRegistrationId', batch([{ destinationDeviceId: 1, type: 'ciphertext', content: 'AAAA' }])],
    ['a missing timestamp', { messages: [envelope(1, 1)] }],
    ['a string timestamp', batch([envelope(1, 1)], { timestamp: '1700000000123' })],
    ['callOffer: true on a ciphertext envelope (MSGR-8.1)', batch([envelope(1, 1, { callOffer: true })])],
    ['callOffer: true on a sync envelope (MSGR-8.1)', batch([envelope(1, 1, { type: 'sync', callOffer: true })])],
    ['callOffer: true on a story envelope (MSGR-23.1)', batch([envelope(1, 1, { type: 'story', callOffer: true })])],
    ['type stories, one letter off the story type (MSGR-23.1)', batch([envelope(1, 1, { type: 'stories' })])],
    ['a non-boolean callOffer (MSGR-8.1)', batch([envelope(1, 1, { type: 'call', callOffer: 'yes' })])],
  ])('rejects %s with 400 before auth', async (_what, payload) => {
    app = withIdlePool()
    const res = await app.inject({ method: 'PUT', url, payload })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })

  it('accepts callOffer on a call envelope, true or false, and callOffer: false on any type, past validation (401, not 400; MSGR-8.1)', async () => {
    app = withIdlePool()
    for (const extra of [{ type: 'call', callOffer: true }, { type: 'call', callOffer: false }, { callOffer: false }, { type: 'call' }]) {
      expect((await app.inject({ method: 'PUT', url, payload: batch([envelope(1, 1, extra)]) })).statusCode).toBe(401)
    }
  })

  it('maps only callOffer === true to the call-offer wake (MSGR-8.1)', () => {
    expect(wakeKindOf({ callOffer: true })).toBe('call-offer')
    expect(wakeKindOf({ callOffer: false })).toBe('ordinary')
    expect(wakeKindOf({})).toBe('ordinary')
    expect(wakeKindOf(undefined)).toBe('ordinary')
  })

  it('asks no wake at all for a typing indicator (MSGR-5.16-SERVER)', () => {
    expect(wakeKindOf({ type: 'typing' })).toBe('none')
    expect(wakeKindOf({ type: 'typing', callOffer: false })).toBe('none')
  })

  it('makes only a prekey or ciphertext envelope alertable; sync, receipt and a non-offer call are ordinary (MSGR-1.17-SERVER)', () => {
    for (const type of ['ciphertext', 'prekey']) {
      expect(wakeKindOf({ type })).toBe('alertable')
      expect(wakeKindOf({ type, callOffer: false })).toBe('alertable')
    }
    // MSGR-23.1-SERVER: a story is background-only, never alertable.
    for (const type of ['receipt', 'sync', 'call', 'story']) {
      expect(wakeKindOf({ type })).toBe('ordinary')
      expect(wakeKindOf({ type, callOffer: false })).toBe('ordinary')
    }
    expect(wakeKindOf({ type: 'call', callOffer: true })).toBe('call-offer')
  })

  it('rejects a non-uuid aci and any query string with 400', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'PUT', url: '/v1/messages/not-an-aci', payload: batch([envelope(1, 1)]) })).statusCode).toBe(400)
    expect((await app.inject({ method: 'PUT', url: `${url}?x=1`, payload: batch([envelope(1, 1)]) })).statusCode).toBe(400)
  })

  it('accepts a multi-MiB batch of large envelopes past body parsing (401, not 413)', async () => {
    app = withIdlePool()
    // 8 x 256 KiB is ~2.8 MB of base64: well past fastify's 1 MiB default bodyLimit.
    const big = Array.from({ length: 8 }, (_, i) => envelope(i + 1, 1, { content: randomBytes(MAX_CONTENT_BYTES).toString('base64') }))
    const payload = JSON.stringify(batch(big))
    expect(payload.length).toBeGreaterThan(2 * 1024 * 1024)
    expect(payload.length).toBeLessThan(MESSAGES_BODY_LIMIT)
    const res = await app.inject({ method: 'PUT', url, payload, headers: { 'content-type': 'application/json' } })
    expect(res.statusCode).toBe(401)
  })
})

describe('pull and ack routes (MSGR-1.7): wiring, auth and schema before any database work (no database)', () => {
  let idlePool: Pool
  const guid = '0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a'

  beforeAll(() => {
    idlePool = new pg.Pool({ connectionString: 'postgres://nobody@127.0.0.1:1/none' })
  })

  afterAll(async () => {
    await idlePool.end()
  })

  function withIdlePool(): FastifyInstance {
    return buildApp(testConfig(), { logStream: new LogCapture(), accounts: { pool: idlePool } })
  }

  it('registers GET /v1/messages and DELETE /v1/messages/:guid behind device auth', async () => {
    app = withIdlePool()
    expect((await app.inject({ method: 'GET', url: '/v1/messages' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'DELETE', url: `/v1/messages/${guid}` })).statusCode).toBe(401)
  })

  it('does not register them on the healthz-only app', async () => {
    app = buildApp(testConfig(), { logStream: new LogCapture() })
    expect((await app.inject({ method: 'GET', url: '/v1/messages' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'DELETE', url: `/v1/messages/${guid}` })).statusCode).toBe(404)
  })

  it.each([
    ['GET with a query string', 'GET', '/v1/messages?limit=5'],
    ['DELETE with a non-uuid guid', 'DELETE', '/v1/messages/not-a-guid'],
    ['DELETE with a query string', 'DELETE', `/v1/messages/${guid}?x=1`],
  ] as const)('rejects %s with 400 before auth', async (_what, method, url) => {
    app = withIdlePool()
    const res = await app.inject({ method, url })
    expect(res.statusCode).toBe(400)
    expect((res.json() as ErrorBody).error.code).toBe('VALIDATION_FAILED')
  })
})
