import Fastify from 'fastify'
import type { FastifyInstance } from 'fastify'
import { afterEach, describe, expect, it } from 'vitest'
import type { DeviceCheck } from '../accounts/account-store.js'
import {
  UNAUTHORIZED_CODE,
  UNAUTHORIZED_MESSAGE,
  authenticatedDevice,
  installDeviceAuth,
  parseDeviceCredential,
} from './device-auth.js'
import type { DeviceVerifier } from './device-auth.js'

const ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'

function basic(raw: string): string {
  return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`
}

describe('parseDeviceCredential', () => {
  it('splits <aci>.<deviceId>:<password>, keeping colons inside the password', () => {
    expect(parseDeviceCredential(basic(`${ACI}.1:pa:ss`))).toEqual({ aci: ACI, deviceId: 1, password: 'pa:ss' })
  })

  it('accepts a case-insensitive scheme and normalises the aci to lower case', () => {
    const header = `bAsIc ${Buffer.from(`${ACI.toUpperCase()}.7:pw`).toString('base64')}`
    expect(parseDeviceCredential(header)).toEqual({ aci: ACI, deviceId: 7, password: 'pw' })
  })

  it.each([
    ['no header', undefined],
    ['a Bearer scheme', `Bearer ${Buffer.from(`${ACI}.1:pw`).toString('base64')}`],
    ['no colon', basic(`${ACI}.1`)],
    ['an empty password', basic(`${ACI}.1:`)],
    ['no device id', basic(`${ACI}:pw`)],
    ['device id 0', basic(`${ACI}.0:pw`)],
    ['a device id beyond smallint', basic(`${ACI}.40000:pw`)],
    ['a leading-zero device id', basic(`${ACI}.01:pw`)],
    ['a non-uuid aci', basic('not-a-uuid.1:pw')],
    ['an over-long password', basic(`${ACI}.1:${'x'.repeat(257)}`)],
    ['non-base64 credentials', 'Basic !!!'],
  ])('rejects %s', (_what, header) => {
    expect(parseDeviceCredential(header)).toBeUndefined()
  })
})

/** A verifier fake: one known device with one password; records every call. */
class FakeVerifier implements DeviceVerifier {
  readonly verified: Array<[string, number]> = []
  readonly touched: Array<[string, number]> = []

  async verifyDevice(aci: string, deviceId: number, password: string): Promise<DeviceCheck> {
    this.verified.push([aci, deviceId])
    return aci === ACI && deviceId === 1 && password === 'right' ? { kind: 'ok' } : { kind: 'unauthorized' }
  }

  async touchLastSeen(aci: string, deviceId: number): Promise<boolean> {
    this.touched.push([aci, deviceId])
    return true
  }
}

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

function appWith(verifier: DeviceVerifier): FastifyInstance {
  const built = Fastify()
  void built.register(async (scope) => {
    installDeviceAuth(scope, verifier)
    scope.get('/whoami', { schema: { querystring: { type: 'object', additionalProperties: false, properties: {} } } }, async (request) =>
      authenticatedDevice(request),
    )
  })
  return built
}

describe('device-auth preHandler', () => {
  it('attaches {aci, deviceId} and touches last_seen_at on a good credential', async () => {
    const verifier = new FakeVerifier()
    app = appWith(verifier)
    const res = await app.inject({ method: 'GET', url: '/whoami', headers: { authorization: basic(`${ACI}.1:right`) } })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toEqual({ aci: ACI, deviceId: 1 })
    expect(verifier.touched).toEqual([[ACI, 1]])
  })

  it('answers every failure with the same 401 body and touches nothing', async () => {
    const verifier = new FakeVerifier()
    app = appWith(verifier)
    const failures = [
      undefined,
      'Basic garbage',
      basic(`${ACI}.1:wrong`),
      basic(`${ACI}.2:right`),
      basic('0b9e1c2d-3f4a-4b5c-8d6e-7f8091a2b3c4.1:right'),
    ]
    const bodies: unknown[] = []
    for (const authorization of failures) {
      const res = await app.inject({
        method: 'GET',
        url: '/whoami',
        headers: authorization === undefined ? {} : { authorization },
      })
      expect(res.statusCode).toBe(401)
      const body = res.json() as { error: { code: string, message: string, requestId: string } }
      expect(Object.keys(body)).toEqual(['error'])
      expect(Object.keys(body.error).sort()).toEqual(['code', 'message', 'requestId'])
      bodies.push({ ...body.error, requestId: undefined })
    }
    for (const body of bodies) expect(body).toEqual({ code: UNAUTHORIZED_CODE, message: UNAUTHORIZED_MESSAGE, requestId: undefined })
    // Malformed headers never reach the store; well-formed ones always do.
    expect(verifier.verified).toHaveLength(3)
    expect(verifier.touched).toEqual([])
  })

  it('makes authenticatedDevice throw on a route outside the scope (a wiring bug, not an anonymous pass)', async () => {
    app = Fastify()
    app.get('/open', async (request) => authenticatedDevice(request))
    expect((await app.inject({ method: 'GET', url: '/open' })).statusCode).toBe(500)
  })
})
