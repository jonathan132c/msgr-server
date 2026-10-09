import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { configDigest, loadConfig } from '../config.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { buildApp } from './app.js'

const config = loadConfig({
  DATABASE_URL: 'postgres://user:secret@db:5432/msgr',
  PUBLIC_BASE_URL: 'https://msgr.example.test',
  VERIFICATION_SENDER: 'log',
  ARGON2_MEMORY_KIB: '65536',
  RATE_LIMIT_PER_MIN: '60',
  NUMBER_HASH_PEPPER: 'test-pepper-not-a-real-secret',
  MSGR_DESTINATION_SEAL_SECRET: 'test-seal-secret-not-a-real-secret',
})

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('GET /healthz', () => {
  it('returns 200 with non-empty buildSha and configDigest and integer uptimeSeconds', async () => {
    app = buildApp(config, { logStream: new LogCapture() })
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.statusCode).toBe(200)
    const body = res.json() as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(['buildSha', 'configDigest', 'uptimeSeconds'])
    expect(body['buildSha']).toBe(config.buildSha)
    expect(typeof body['buildSha']).toBe('string')
    expect((body['buildSha'] as string).length).toBeGreaterThan(0)
    expect(body['configDigest']).toBe(configDigest(config))
    expect(Number.isInteger(body['uptimeSeconds'])).toBe(true)
  })

  it('never exposes the DATABASE_URL secret', async () => {
    app = buildApp(config, { logStream: new LogCapture() })
    const res = await app.inject({ method: 'GET', url: '/healthz' })
    expect(res.body).not.toContain('secret')
  })
})

describe('strict validation and the error envelope', () => {
  function withEchoRoute(capture: LogCapture): FastifyInstance {
    const built = buildApp(config, { logStream: capture })
    built.post(
      '/echo',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['name'],
            properties: { name: { type: 'string' }, password: { type: 'string' } },
          },
        },
      },
      async (request) => {
        request.log.info({ body: request.body }, 'handling echo')
        return { ok: true }
      },
    )
    return built
  }

  it('rejects an unknown body key with 400 and an envelope carrying the request id', async () => {
    app = withEchoRoute(new LogCapture())
    const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: 'a', extra: 1 } })
    expect(res.statusCode).toBe(400)
    const body = res.json() as { error: { code: string, message: string, requestId: string } }
    expect(body.error.code).toBe('VALIDATION_FAILED')
    expect(body.error.message.length).toBeGreaterThan(0)
    expect(body.error.requestId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('does not coerce a wrongly-typed field', async () => {
    app = withEchoRoute(new LogCapture())
    const res = await app.inject({ method: 'POST', url: '/echo', payload: { name: 42 } })
    expect(res.statusCode).toBe(400)
  })

  it('wraps an unknown route in the envelope too', async () => {
    app = buildApp(config, { logStream: new LogCapture() })
    const res = await app.inject({ method: 'GET', url: '/nope' })
    expect(res.statusCode).toBe(404)
    const body = res.json() as { error: { code: string, requestId: string } }
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.requestId.length).toBeGreaterThan(0)
  })

  it('hides a 5xx error message behind a fixed string', async () => {
    app = buildApp(config, { logStream: new LogCapture() })
    app.get('/boom', { schema: {} }, async () => {
      throw new Error('select * from accounts failed')
    })
    const res = await app.inject({ method: 'GET', url: '/boom' })
    expect(res.statusCode).toBe(500)
    expect(res.body).not.toContain('accounts')
    expect((res.json() as { error: { code: string } }).error.code).toBe('INTERNAL')
  })
})

describe('structured logging', () => {
  it('redacts password and authorization and stamps the request id on every request line', async () => {
    const capture = new LogCapture()
    app = buildApp(config, { logStream: capture })
    app.post(
      '/login',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['password'],
            properties: {
              password: { type: 'string' },
              pin: { type: 'string' },
              code: { type: 'string' },
              number: { type: 'string' },
              nickname: { type: 'string' },
              reservationToken: { type: 'string' },
            },
          },
        },
      },
      async (request) => {
        request.log.info({ body: request.body, headers: request.headers }, 'handling login')
        request.log.info({ password: 'hunter2-top' }, 'top-level field')
        return { ok: true }
      },
    )
    const res = await app.inject({
      method: 'POST',
      url: '/login',
      headers: { authorization: 'Bearer tok-abc123' },
      payload: {
        password: 'hunter2-body',
        pin: '4321',
        code: '135790',
        number: '+15555550123',
        nickname: 'rowan-the-nick',
        reservationToken: 'tok-reserve-xyz',
      },
    })
    expect(res.statusCode).toBe(200)

    const handled = await capture.waitFor('handling login', (l) => l['msg'] === 'handling login')
    await capture.waitFor('top-level field', (l) => l['msg'] === 'top-level field')
    await capture.waitFor('request completed', (l) => l['msg'] === 'request completed')

    expect(handled['body']).toEqual({
      password: '[Redacted]',
      pin: '[Redacted]',
      code: '[Redacted]',
      number: '[Redacted]',
      nickname: '[Redacted]',
      reservationToken: '[Redacted]',
    })
    expect((handled['headers'] as Record<string, unknown>)['authorization']).toBe('[Redacted]')

    const all = capture.raw.join('\n')
    for (const secret of ['hunter2-body', 'hunter2-top', '4321', '135790', '+15555550123', 'tok-abc123', 'rowan-the-nick', 'tok-reserve-xyz']) {
      expect(all).not.toContain(secret)
    }

    const reqId = handled['reqId']
    expect(typeof reqId).toBe('string')
    const requestLines = capture.lines().filter((l) => l['reqId'] !== undefined)
    expect(requestLines.length).toBeGreaterThanOrEqual(4)
    for (const line of requestLines) expect(line['reqId']).toBe(reqId)
  })
})

describe('log redaction of contact-discovery fields (MSGR-2.3-SERVER)', () => {
  it('redacts pepper, hashes and numberHash wherever a handler logs them', async () => {
    const capture = new LogCapture()
    app = buildApp(config, { logStream: capture })
    app.post(
      '/discover',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['hashes'],
            properties: { hashes: { type: 'array', items: { type: 'string' } } },
          },
        },
      },
      async (request) => {
        request.log.info({ body: request.body, pepper: 'pepper-leak-1', match: { numberHash: 'hash-leak-2' } }, 'handling discover')
        return { ok: true }
      },
    )
    const res = await app.inject({ method: 'POST', url: '/discover', payload: { hashes: ['hash-leak-3'] } })
    expect(res.statusCode).toBe(200)

    const handled = await capture.waitFor('handling discover', (l) => l['msg'] === 'handling discover')
    expect(handled['pepper']).toBe('[Redacted]')
    expect(handled['body']).toEqual({ hashes: '[Redacted]' })
    expect(handled['match']).toEqual({ numberHash: '[Redacted]' })
    const all = capture.raw.join('\n')
    for (const leak of ['pepper-leak-1', 'hash-leak-2', 'hash-leak-3']) expect(all).not.toContain(leak)
  })
})

describe('log redaction of profile fields (MSGR-2.2-SERVER)', () => {
  it('redacts the profile ciphertexts and the presigned avatar URLs wherever a handler logs them', async () => {
    const capture = new LogCapture()
    app = buildApp(config, { logStream: capture })
    app.put(
      '/profile-log',
      {
        schema: {
          body: {
            type: 'object',
            additionalProperties: false,
            required: ['nameCiphertext', 'aboutCiphertext'],
            properties: { nameCiphertext: { type: 'string' }, aboutCiphertext: { type: 'string' } },
          },
        },
      },
      async (request) => {
        request.log.info({ body: request.body, upload: { uploadUrl: 'url-leak-3' }, avatarUrl: 'url-leak-4' }, 'handling profile')
        return { ok: true }
      },
    )
    const res = await app.inject({ method: 'PUT', url: '/profile-log', payload: { nameCiphertext: 'name-leak-1', aboutCiphertext: 'about-leak-2' } })
    expect(res.statusCode).toBe(200)

    const handled = await capture.waitFor('handling profile', (l) => l['msg'] === 'handling profile')
    expect(handled['body']).toEqual({ nameCiphertext: '[Redacted]', aboutCiphertext: '[Redacted]' })
    expect(handled['upload']).toEqual({ uploadUrl: '[Redacted]' })
    expect(handled['avatarUrl']).toBe('[Redacted]')
    const all = capture.raw.join('\n')
    for (const leak of ['name-leak-1', 'about-leak-2', 'url-leak-3', 'url-leak-4']) expect(all).not.toContain(leak)
  })
})

describe('log redaction of attachment URLs (MSGR-5.1-SERVER)', () => {
  it('redacts a presigned attachment download URL (and upload URL) wherever a handler logs it', async () => {
    const capture = new LogCapture()
    app = buildApp(config, { logStream: capture })
    app.get('/attachment-log', async (request) => {
      request.log.info({ downloadUrl: 'url-leak-5', reply: { downloadUrl: 'url-leak-6' }, upload: { uploadUrl: 'url-leak-7' } }, 'handling attachment')
      return { ok: true }
    })
    expect((await app.inject({ method: 'GET', url: '/attachment-log' })).statusCode).toBe(200)
    const handled = await capture.waitFor('handling attachment', (l) => l['msg'] === 'handling attachment')
    expect(handled['downloadUrl']).toBe('[Redacted]')
    expect(handled['reply']).toEqual({ downloadUrl: '[Redacted]' })
    expect(handled['upload']).toEqual({ uploadUrl: '[Redacted]' })
    const all = capture.raw.join('\n')
    for (const leak of ['url-leak-5', 'url-leak-6', 'url-leak-7']) expect(all).not.toContain(leak)
  })
})

describe('GET /metrics (ticket MSGR-1.7): counters behind a config CIDR', () => {
  // app.inject's socket peer is 127.0.0.1; with one trusted hop the rightmost
  // X-Forwarded-For entry (what the edge proxy appends) is the caller.
  function withCidrs(cidrs: string | undefined, metrics = new MetricsRegistry()): FastifyInstance {
    const env = cidrs === undefined ? {} : { MSGR_METRICS_ALLOW_CIDRS: cidrs }
    return buildApp(testConfig(env), { logStream: new LogCapture(), metrics })
  }

  it('serves the delivery counters in Prometheus text to a caller inside the allowed CIDR', async () => {
    app = withCidrs('127.0.0.0/8')
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(200)
    expect(res.headers['content-type']).toContain('text/plain')
    for (const name of ['msgr_envelopes_pushed_total', 'msgr_envelopes_acked_total', 'msgr_envelopes_redelivered_total']) {
      expect(res.body).toContain(`# TYPE ${name} counter`)
      expect(res.body).toMatch(new RegExp(`^${name} 0$`, 'm'))
    }
  })

  it('reports the current values of the registry it was given', async () => {
    const metrics = new MetricsRegistry()
    app = withCidrs('127.0.0.1/32', metrics)
    metrics.counter('msgr_envelopes_pushed_total', 'ignored: already registered').inc(3)
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.body).toMatch(/^msgr_envelopes_pushed_total 3$/m)
  })

  it('refuses everyone with 403 when no CIDR is configured (closed by default)', async () => {
    app = withCidrs(undefined)
    const res = await app.inject({ method: 'GET', url: '/metrics' })
    expect(res.statusCode).toBe(403)
    expect(res.json()).toMatchObject({ error: { code: 'FORBIDDEN' } })
    expect(res.body).not.toContain('msgr_envelopes')
  })

  it('refuses a caller outside the allowed CIDR with 403', async () => {
    app = withCidrs('10.0.0.0/8, fd00::/8')
    expect((await app.inject({ method: 'GET', url: '/metrics' })).statusCode).toBe(403)
  })

  it('judges the proxy-appended X-Forwarded-For hop, not a client-written leftmost one', async () => {
    app = withCidrs('10.0.0.0/8')
    const inside = await app.inject({ method: 'GET', url: '/metrics', headers: { 'x-forwarded-for': '10.1.2.3' } })
    expect(inside.statusCode).toBe(200)
    const forged = await app.inject({ method: 'GET', url: '/metrics', headers: { 'x-forwarded-for': '10.1.2.3, 203.0.113.9' } })
    expect(forged.statusCode).toBe(403)
  })

  it('checks an IPv4-mapped IPv6 caller as its IPv4 address', async () => {
    app = withCidrs('10.0.0.0/8')
    const res = await app.inject({ method: 'GET', url: '/metrics', headers: { 'x-forwarded-for': '::ffff:10.9.8.7' } })
    expect(res.statusCode).toBe(200)
  })

  it('rejects any query string with 400', async () => {
    app = withCidrs('127.0.0.0/8')
    expect((await app.inject({ method: 'GET', url: '/metrics?x=1' })).statusCode).toBe(400)
  })
})
