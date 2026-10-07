import { Writable } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { configDigest, loadConfig } from '../config.js'
import { buildApp } from './app.js'

const config = loadConfig({
  DATABASE_URL: 'postgres://user:secret@db:5432/msgr',
  PUBLIC_BASE_URL: 'https://msgr.example.test',
  VERIFICATION_SENDER: 'log',
  ARGON2_MEMORY_KIB: '65536',
  RATE_LIMIT_PER_MIN: '60',
  NUMBER_HASH_PEPPER: 'test-pepper-not-a-real-secret',
})

type LogLine = Record<string, unknown>

// Collects the app's JSON log lines and lets a test await the line it needs,
// rather than asserting right after inject() (onResponse logging can trail it).
class LogCapture extends Writable {
  readonly raw: string[] = []
  private waiters: Array<{ match: (line: LogLine) => boolean, resolve: (line: LogLine) => void }> = []

  override _write(chunk: Buffer | string, _enc: BufferEncoding, done: (err?: Error | null) => void): void {
    for (const text of chunk.toString().split('\n')) {
      if (text.trim() === '') continue
      this.raw.push(text)
      const line = JSON.parse(text) as LogLine
      this.waiters = this.waiters.filter((w) => {
        if (!w.match(line)) return true
        w.resolve(line)
        return false
      })
    }
    done()
  }

  lines(): LogLine[] {
    return this.raw.map((text) => JSON.parse(text) as LogLine)
  }

  /** Resolve with the first line (already seen or future) matching; reject after a bounded wait. */
  waitFor(what: string, match: (line: LogLine) => boolean, timeoutMs = 5000): Promise<LogLine> {
    const seen = this.lines().find(match)
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`log line never appeared: ${what}`)), timeoutMs)
      this.waiters.push({
        match,
        resolve: (line) => {
          clearTimeout(timer)
          resolve(line)
        },
      })
    })
  }
}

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
            properties: { password: { type: 'string' }, pin: { type: 'string' }, code: { type: 'string' }, number: { type: 'string' } },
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
      payload: { password: 'hunter2-body', pin: '4321', code: '135790', number: '+15555550123' },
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
    })
    expect((handled['headers'] as Record<string, unknown>)['authorization']).toBe('[Redacted]')

    const all = capture.raw.join('\n')
    for (const secret of ['hunter2-body', 'hunter2-top', '4321', '135790', '+15555550123', 'tok-abc123']) {
      expect(all).not.toContain(secret)
    }

    const reqId = handled['reqId']
    expect(typeof reqId).toBe('string')
    const requestLines = capture.lines().filter((l) => l['reqId'] !== undefined)
    expect(requestLines.length).toBeGreaterThanOrEqual(4)
    for (const line of requestLines) expect(line['reqId']).toBe(reqId)
  })
})
