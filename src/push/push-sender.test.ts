import { once } from 'node:events'
import { createPublicKey, verify } from 'node:crypto'
import { createServer } from 'node:http2'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { loadConfig } from '../config.js'
import type { ApnsConfig, FcmConfig } from '../config.js'
import { TEST_ENV, apnsTestEnv, fcmTestEnv } from '../testing/fixtures.js'
import {
  APNS_ALERT_PAYLOAD,
  APNS_JWT_TTL_MS,
  APNS_ORIGINS,
  APNS_VOIP_PAYLOAD,
  APNS_WAKE_PAYLOAD,
  ApnsProviderToken,
  ApnsPushSender,
  FCM_API_BASE,
  FCM_SCOPE,
  FCM_WAKE_DATA,
  FcmPushSender,
  Http2Transport,
  LogPushSender,
  PushSendError,
  UNCONFIGURED_REASON,
  UnconfiguredPushSender,
  createPushSenders,
  fcmWakeMessage,
} from './push-sender.js'
import type { Http2Post, PushFetch } from './push-sender.js'

const APNS_TOKEN = 'a1'.repeat(32)
const FCM_TOKEN = 'fcm-token_ABC:def-123'

function apnsConfig(): ApnsConfig {
  const config = loadConfig({ ...TEST_ENV, ...apnsTestEnv() }).apns
  if (config === undefined) throw new Error('apnsTestEnv must configure APNs')
  return config
}

function fcmConfig(): FcmConfig {
  const config = loadConfig({ ...TEST_ENV, ...fcmTestEnv() }).fcm
  if (config === undefined) throw new Error('fcmTestEnv must configure FCM')
  return config
}

function decodeJwt(jwt: string): { header: Record<string, unknown>, claims: Record<string, unknown>, input: string, signature: Buffer } {
  const [header = '', claims = '', signature = ''] = jwt.split('.')
  return {
    header: JSON.parse(Buffer.from(header, 'base64url').toString()) as Record<string, unknown>,
    claims: JSON.parse(Buffer.from(claims, 'base64url').toString()) as Record<string, unknown>,
    input: `${header}.${claims}`,
    signature: Buffer.from(signature, 'base64url'),
  }
}

interface Http2Call {
  origin: string
  path: string
  headers: Record<string, string>
  body: string
}

function recordingHttp2(status: number, body = ''): { post: Http2Post, calls: Http2Call[] } {
  const calls: Http2Call[] = []
  return {
    calls,
    post: async (origin, path, headers, requestBody) => {
      calls.push({ origin, path, headers, body: requestBody })
      return { status, body }
    },
  }
}

interface FetchCall {
  url: string
  init: { method: string, headers: Record<string, string>, body: string, signal: AbortSignal }
}

function fakeFetch(answers: Array<{ status: number, body: string }>): { fetch: PushFetch, calls: FetchCall[] } {
  const calls: FetchCall[] = []
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init })
      const answer = answers.shift() ?? { status: 500, body: '' }
      return { status: answer.status, text: async () => answer.body }
    },
  }
}

const OAUTH_OK = { status: 200, body: JSON.stringify({ access_token: 'ya29.test-access', expires_in: 3599, token_type: 'Bearer' }) }

async function sendError(promise: Promise<void>): Promise<PushSendError> {
  try {
    await promise
  } catch (err) {
    if (err instanceof PushSendError) return err
    throw err
  }
  throw new Error('expected a PushSendError')
}

describe('LogPushSender', () => {
  it('records the FCM wake as the data map {wake: "1"} and nothing else', async () => {
    const sender = new LogPushSender('fcm')
    await sender.send(FCM_TOKEN)
    expect(sender.wakes).toEqual([{ platform: 'fcm', payload: { wake: '1' } }])
  })

  it('records the APNs wake as content-available with no alert', async () => {
    const sender = new LogPushSender('apns')
    await sender.send(APNS_TOKEN)
    expect(sender.wakes).toEqual([{ platform: 'apns', payload: { aps: { 'content-available': 1 } } }])
  })

  it('records the apns-voip wake as an empty aps: no alert, sound, badge or data (MSGR-8.1)', async () => {
    const sender = new LogPushSender('apns-voip')
    await sender.send(APNS_TOKEN)
    expect(sender.wakes).toEqual([{ platform: 'apns-voip', payload: { aps: {} } }])
    expect(sender.wakes[0]?.payload).toBe(APNS_VOIP_PAYLOAD)
  })
})

describe('ApnsPushSender kind voip (MSGR-8.1)', () => {
  it('sends a PushKit push: push type voip, priority 10, the .voip topic, expiration 0, body exactly {aps: {}}', async () => {
    const http2 = recordingHttp2(200)
    await new ApnsPushSender(apnsConfig(), http2.post, () => 1_700_000_000_000, undefined, { kind: 'voip' }).send(APNS_TOKEN)
    const call = http2.calls[0]
    expect(call?.path).toBe(`/3/device/${APNS_TOKEN}`)
    expect(call?.body).toBe('{"aps":{}}')
    expect(call?.headers).toEqual({
      authorization: expect.stringMatching(/^bearer [\w-]+\.[\w-]+\.[\w-]+$/) as unknown,
      'apns-push-type': 'voip',
      'apns-priority': '10',
      'apns-topic': 'app.msgr.ios.voip',
      'apns-expiration': '0',
      'content-type': 'application/json',
    })
  })

  it('leaves the background sender\'s headers exactly as MSGR-1.8 sent them', async () => {
    const http2 = recordingHttp2(200)
    await new ApnsPushSender(apnsConfig(), http2.post).send(APNS_TOKEN)
    expect(Object.keys(http2.calls[0]?.headers ?? {}).sort()).toEqual(['apns-priority', 'apns-push-type', 'apns-topic', 'authorization', 'content-type'])
  })

  it('maps a VoIP 410 to an unregistered PushSendError like the background sender', async () => {
    const http2 = recordingHttp2(410, JSON.stringify({ reason: 'Unregistered' }))
    const err = await sendError(new ApnsPushSender(apnsConfig(), http2.post, Date.now, undefined, { kind: 'voip' }).send(APNS_TOKEN))
    expect(err).toMatchObject({ status: 410, reason: 'Unregistered', unregistered: true })
  })

  it('shares one provider JWT between the background and VoIP senders, so one connection never alternates tokens', async () => {
    const http2 = recordingHttp2(200)
    let now = 1_700_000_000_000
    const shared = new ApnsProviderToken(apnsConfig(), () => now)
    const background = new ApnsPushSender(apnsConfig(), http2.post, () => now, undefined, { providerToken: shared })
    const voip = new ApnsPushSender(apnsConfig(), http2.post, () => now, undefined, { kind: 'voip', providerToken: shared })
    await background.send(APNS_TOKEN)
    now += 1_000
    await voip.send(APNS_TOKEN)
    const auth = http2.calls.map((c) => c.headers['authorization'])
    expect(auth[0]).toBe(auth[1])
  })

  it('re-signs the shared JWT for both senders after either one is refused with 403', async () => {
    let status = 403
    const calls: string[] = []
    const post: Http2Post = async (_origin, _path, headers) => {
      calls.push(headers['authorization'] ?? '')
      return { status, body: '{"reason":"ExpiredProviderToken"}' }
    }
    let now = 1_700_000_000_000
    const shared = new ApnsProviderToken(apnsConfig(), () => now)
    const voip = new ApnsPushSender(apnsConfig(), post, () => now, undefined, { kind: 'voip', providerToken: shared })
    const background = new ApnsPushSender(apnsConfig(), post, () => now, undefined, { providerToken: shared })
    await sendError(voip.send(APNS_TOKEN))
    status = 200
    now += 1_000
    await background.send(APNS_TOKEN)
    expect(calls[1]).not.toBe(calls[0])
  })
})

describe('ApnsPushSender', () => {
  it('sends a background push whose whole body is content-available: 1, authenticated by an ES256 provider JWT', async () => {
    const http2 = recordingHttp2(200)
    const config = apnsConfig()
    await new ApnsPushSender(config, http2.post, () => 1_700_000_000_000).send(APNS_TOKEN)
    expect(http2.calls).toHaveLength(1)
    const call = http2.calls[0]
    expect(call?.origin).toBe(APNS_ORIGINS.sandbox)
    expect(call?.path).toBe(`/3/device/${APNS_TOKEN}`)
    expect(JSON.parse(call?.body ?? '')).toEqual({ aps: { 'content-available': 1 } })
    expect(JSON.parse(call?.body ?? '')).toEqual(APNS_WAKE_PAYLOAD)
    expect(call?.headers).toMatchObject({
      'apns-push-type': 'background',
      'apns-priority': '5',
      'apns-topic': 'app.msgr.ios',
    })
    const jwt = decodeJwt((call?.headers['authorization'] ?? '').replace(/^bearer /, ''))
    expect(jwt.header).toEqual({ alg: 'ES256', kid: 'ABC123DEFG' })
    expect(jwt.claims).toEqual({ iss: 'TEAM123456', iat: 1_700_000_000 })
    // JOSE ES256 is the raw 64-byte r||s signature, not DER.
    expect(jwt.signature).toHaveLength(64)
    const publicKey = createPublicKey(config.keyP8)
    expect(verify('sha256', Buffer.from(jwt.input), { key: publicKey, dsaEncoding: 'ieee-p1363' }, jwt.signature)).toBe(true)
  })

  it('sends the opted-in alert as mutable-content: 1 beside the unchanged generic alert, sound and content-available (MSGR-1.16)', async () => {
    const http2 = recordingHttp2(200)
    await new ApnsPushSender(apnsConfig(), http2.post, () => 1_700_000_000_000).send(APNS_TOKEN, { alert: true })
    const call = http2.calls[0]
    expect(JSON.parse(call?.body ?? '')).toEqual({
      aps: { alert: { title: 'msgr', body: 'New message' }, sound: 'default', 'content-available': 1, 'mutable-content': 1 },
      'msgr.remote-alert': true,
    })
    expect(JSON.parse(call?.body ?? '')).toEqual(APNS_ALERT_PAYLOAD)
    expect(call?.headers).toMatchObject({
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-collapse-id': 'msgr-messages',
    })
    // The extension replaces the body on-device; the relay still sends nothing that names a message.
    for (const word of ['guid', 'sender', 'count']) expect(call?.body).not.toContain(word)
  })

  it('sends alert: false as the background wake: no collapse id, no sound, no alert (MSGR-1.17-SERVER)', async () => {
    const http2 = recordingHttp2(200)
    await new ApnsPushSender(apnsConfig(), http2.post, () => 1_700_000_000_000).send(APNS_TOKEN, { alert: false })
    const call = http2.calls[0]
    expect(call?.body).toBe('{"aps":{"content-available":1}}')
    expect(call?.headers).not.toHaveProperty('apns-collapse-id')
    expect(call?.headers).toMatchObject({ 'apns-push-type': 'background', 'apns-priority': '5' })
  })

  it('keeps the silent wake, VoIP and FCM payloads byte-identical to MSGR-1.8 / MSGR-8.1 (MSGR-1.16)', () => {
    expect(JSON.stringify(APNS_WAKE_PAYLOAD)).toBe('{"aps":{"content-available":1}}')
    expect(JSON.stringify(APNS_VOIP_PAYLOAD)).toBe('{"aps":{}}')
    expect(JSON.stringify(FCM_WAKE_DATA)).toBe('{"wake":"1"}')
    expect(JSON.stringify(fcmWakeMessage(FCM_TOKEN))).toBe(`{"message":{"token":"${FCM_TOKEN}","data":{"wake":"1"},"android":{"priority":"high"}}}`)
  })

  it('targets the production gateway when APNS_ENV=production', async () => {
    const http2 = recordingHttp2(200)
    await new ApnsPushSender({ ...apnsConfig(), env: 'production' }, http2.post).send(APNS_TOKEN)
    expect(http2.calls[0]?.origin).toBe('https://api.push.apple.com')
  })

  it('reuses the provider JWT inside its TTL and re-signs after it', async () => {
    const http2 = recordingHttp2(200)
    let now = 1_700_000_000_000
    const sender = new ApnsPushSender(apnsConfig(), http2.post, () => now)
    await sender.send(APNS_TOKEN)
    now += 60_000
    await sender.send(APNS_TOKEN)
    now += APNS_JWT_TTL_MS
    await sender.send(APNS_TOKEN)
    const auth = http2.calls.map((c) => c.headers['authorization'])
    expect(auth[0]).toBe(auth[1])
    expect(auth[2]).not.toBe(auth[1])
  })

  it('maps 410 Unregistered to an unregistered PushSendError that never carries the token (AC4)', async () => {
    const http2 = recordingHttp2(410, JSON.stringify({ reason: 'Unregistered', timestamp: 1_700_000_000_000 }))
    const err = await sendError(new ApnsPushSender(apnsConfig(), http2.post).send(APNS_TOKEN))
    expect(err.status).toBe(410)
    expect(err.reason).toBe('Unregistered')
    expect(err.unregistered).toBe(true)
    expect(err.message).not.toContain(APNS_TOKEN)
  })

  it('treats any other refusal as a plain failure, and a provider reason that is not a bare code as unknown', async () => {
    const bad = await sendError(new ApnsPushSender(apnsConfig(), recordingHttp2(400, '{"reason":"BadDeviceToken"}').post).send(APNS_TOKEN))
    expect(bad).toMatchObject({ status: 400, reason: 'BadDeviceToken', unregistered: false })
    const odd = await sendError(new ApnsPushSender(apnsConfig(), recordingHttp2(500, `{"reason":"${APNS_TOKEN} x"}`).post).send(APNS_TOKEN))
    expect(odd.reason).toBe('unknown')
  })

  it('wraps a transport error in a PushSendError carrying only the error code', async () => {
    const post: Http2Post = async () => {
      throw Object.assign(new Error(`connect failed for /3/device/${APNS_TOKEN}`), { code: 'ECONNREFUSED' })
    }
    const err = await sendError(new ApnsPushSender(apnsConfig(), post).send(APNS_TOKEN))
    expect(err).toMatchObject({ status: 0, reason: 'transport_ECONNREFUSED', unregistered: false })
    expect(err.message).not.toContain(APNS_TOKEN)
  })
})

describe('FcmPushSender', () => {
  it('exchanges an RS256 service-account JWT, then sends a data-only {wake: "1"} at high priority', async () => {
    const fake = fakeFetch([OAUTH_OK, { status: 200, body: '{"name":"projects/msgr-test/messages/1"}' }])
    const config = fcmConfig()
    await new FcmPushSender(config, fake.fetch, () => 1_700_000_000_000).send(FCM_TOKEN)
    expect(fake.calls).toHaveLength(2)

    const [oauth, send] = fake.calls
    expect(oauth?.url).toBe('https://oauth2.example.test/token')
    const form = new URLSearchParams(oauth?.init.body)
    expect(form.get('grant_type')).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    const jwt = decodeJwt(form.get('assertion') ?? '')
    expect(jwt.header).toEqual({ alg: 'RS256', typ: 'JWT' })
    expect(jwt.claims).toEqual({
      iss: 'push@msgr-test.iam.gserviceaccount.com',
      scope: FCM_SCOPE,
      aud: 'https://oauth2.example.test/token',
      iat: 1_700_000_000,
      exp: 1_700_003_600,
    })
    expect(verify('sha256', Buffer.from(jwt.input), createPublicKey(config.privateKey), jwt.signature)).toBe(true)

    expect(send?.url).toBe(`${FCM_API_BASE}/projects/msgr-test/messages:send`)
    expect(send?.init.headers['authorization']).toBe('Bearer ya29.test-access')
    const body = JSON.parse(send?.init.body ?? '') as { message: Record<string, unknown> }
    expect(body).toEqual({ message: { token: FCM_TOKEN, data: { wake: '1' }, android: { priority: 'high' } } })
    // Data-only: no notification block, and the data map is exactly FCM_WAKE_DATA.
    expect(Object.keys(body.message).sort()).toEqual(['android', 'data', 'token'])
    expect(body.message['data']).toEqual(FCM_WAKE_DATA)
  })

  it('bounds both the token exchange and the send with an abort signal, so a stalled Google endpoint cannot hold a wake open', async () => {
    const fake = fakeFetch([OAUTH_OK, { status: 200, body: '{}' }])
    await new FcmPushSender(fcmConfig(), fake.fetch).send(FCM_TOKEN)
    expect(fake.calls).toHaveLength(2)
    for (const call of fake.calls) {
      expect(call.init.signal).toBeInstanceOf(AbortSignal)
      expect(call.init.signal.aborted).toBe(false)
    }
  })

  it('surfaces an aborted (timed-out) FCM request as a transport PushSendError', async () => {
    const hung: PushFetch = async (_url, init) => {
      throw init.signal.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    const err = await sendError(new FcmPushSender(fcmConfig(), hung).send(FCM_TOKEN))
    expect(err).toBeInstanceOf(PushSendError)
    expect(err.status).toBe(0)
    expect(err.unregistered).toBe(false)
  })

  it('caches the access token until shortly before it expires', async () => {
    let now = 1_700_000_000_000
    const fake = fakeFetch([OAUTH_OK, { status: 200, body: '{}' }, { status: 200, body: '{}' }, OAUTH_OK, { status: 200, body: '{}' }])
    const sender = new FcmPushSender(fcmConfig(), fake.fetch, () => now)
    await sender.send(FCM_TOKEN)
    await sender.send(FCM_TOKEN)
    now += 3_599_000
    await sender.send(FCM_TOKEN)
    expect(fake.calls.map((c) => c.url.endsWith('/token'))).toEqual([true, false, false, true, false])
  })

  it('maps UNREGISTERED to an unregistered PushSendError that never carries the token', async () => {
    const unregistered = {
      error: {
        code: 404,
        status: 'NOT_FOUND',
        message: `Requested entity was not found: ${FCM_TOKEN}`,
        details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'UNREGISTERED' }],
      },
    }
    const fake = fakeFetch([OAUTH_OK, { status: 404, body: JSON.stringify(unregistered) }])
    const err = await sendError(new FcmPushSender(fcmConfig(), fake.fetch).send(FCM_TOKEN))
    expect(err).toMatchObject({ status: 404, reason: 'UNREGISTERED', unregistered: true })
    expect(err.message).not.toContain(FCM_TOKEN)
  })

  it('treats INVALID_ARGUMENT as a plain failure', async () => {
    const body = JSON.stringify({ error: { code: 400, status: 'INVALID_ARGUMENT', details: [] } })
    const err = await sendError(new FcmPushSender(fcmConfig(), fakeFetch([OAUTH_OK, { status: 400, body }]).fetch).send(FCM_TOKEN))
    expect(err).toMatchObject({ status: 400, reason: 'INVALID_ARGUMENT', unregistered: false })
  })

  it('fails without sending when the OAuth exchange is refused, never echoing the response', async () => {
    const fake = fakeFetch([{ status: 400, body: '{"error":"invalid_grant","error_description":"secret detail"}' }])
    const err = await sendError(new FcmPushSender(fcmConfig(), fake.fetch).send(FCM_TOKEN))
    expect(err).toMatchObject({ status: 400, reason: 'oauth_token_exchange_failed', unregistered: false })
    expect(err.message).not.toContain('secret detail')
    expect(fake.calls).toHaveLength(1)
  })
})

describe('createPushSenders', () => {
  it('selects a real sender per configured platform', () => {
    const senders = createPushSenders(loadConfig({ ...TEST_ENV, ...apnsTestEnv(), ...fcmTestEnv() }), {
      http2: recordingHttp2(200).post,
      fetch: fakeFetch([]).fetch,
    })
    expect(senders.apns).toBeInstanceOf(ApnsPushSender)
    expect(senders['apns-voip']).toBeInstanceOf(ApnsPushSender)
    expect(senders.fcm).toBeInstanceOf(FcmPushSender)
  })

  it('builds the apns-voip sender from the APNS_* credentials, sending VoIP pushes on the shared provider JWT (MSGR-8.1)', async () => {
    const http2 = recordingHttp2(200)
    const senders = createPushSenders(loadConfig({ ...TEST_ENV, ...apnsTestEnv() }), { http2: http2.post, now: () => 1_700_000_000_000 })
    await senders.apns.send(APNS_TOKEN)
    await senders['apns-voip'].send(APNS_TOKEN)
    expect(http2.calls.map((c) => c.headers['apns-push-type'])).toEqual(['background', 'voip'])
    expect(http2.calls[1]?.headers['apns-topic']).toBe('app.msgr.ios.voip')
    expect(http2.calls[0]?.headers['authorization']).toBe(http2.calls[1]?.headers['authorization'])
  })

  it('fails every send loudly for a platform with no credentials, rather than silently doing nothing', async () => {
    const senders = createPushSenders(loadConfig(TEST_ENV))
    expect(senders.apns).toBeInstanceOf(UnconfiguredPushSender)
    expect(senders.fcm).toBeInstanceOf(UnconfiguredPushSender)
    expect(senders['apns-voip']).toBeInstanceOf(UnconfiguredPushSender)
    expect(await sendError(senders['apns-voip'].send(APNS_TOKEN))).toMatchObject({ reason: UNCONFIGURED_REASON, unregistered: false })
    expect(await sendError(senders.apns.send(APNS_TOKEN))).toMatchObject({ reason: UNCONFIGURED_REASON, unregistered: false })
    expect(await sendError(senders.fcm.send(FCM_TOKEN))).toMatchObject({ reason: UNCONFIGURED_REASON, unregistered: false })
  })
})

describe('Http2Transport', () => {
  it('POSTs over one HTTP/2 session and returns the status and body (cleartext h2c stands in for Apple)', async () => {
    const server = createServer()
    const seen: Array<{ headers: Record<string, unknown>, body: string }> = []
    server.on('stream', (stream, headers) => {
      let body = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk: string) => {
        body += chunk
      })
      stream.on('end', () => {
        seen.push({ headers: { ...headers }, body })
        stream.respond({ ':status': 410, 'content-type': 'application/json' })
        stream.end('{"reason":"Unregistered"}')
      })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const transport = new Http2Transport()
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      const first = await transport.post(origin, '/3/device/abc', { 'apns-topic': 't' }, '{"a":1}')
      const second = await transport.post(origin, '/3/device/def', {}, '{}')
      expect(first).toEqual({ status: 410, body: '{"reason":"Unregistered"}' })
      expect(second.status).toBe(410)
      expect(seen[0]).toMatchObject({ headers: { ':method': 'POST', ':path': '/3/device/abc', 'apns-topic': 't' }, body: '{"a":1}' })
    } finally {
      transport.close()
      server.close()
    }
  })
})
