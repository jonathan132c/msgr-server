import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { ConnectionRegistry } from '../delivery/websocket.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { PushMetrics } from './metrics.js'
import { LogPushSender, PushSendError, UNCONFIGURED_REASON, UnconfiguredPushSender, fcmWakeMessage } from './push-sender.js'
import type { PushSender, PushSenders } from './push-sender.js'
import { channelOf } from './token-store.js'
import type { PushChannel, PushToken, PushTokenLookup } from './token-store.js'
import { TOKEN_DROPPED_MESSAGE, WAKE_DEBOUNCE_MS, WAKE_FAILED_MESSAGE, PushWaker } from './wake.js'

const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const FCM_TOKEN = 'fcm-device-token_SECRET-ish:0123456789'
const APNS_TOKEN = 'ab'.repeat(32)
const VOIP_TOKEN = 'cd'.repeat(32)

/** An in-memory token table with PushTokenStore's two slots per device (MSGR-8.1): get/delete only, like the wake path uses. */
class FakeTokens implements PushTokenLookup {
  readonly rows = new Map<string, PushToken>()
  readonly deletes: Array<{ aci: string, deviceId: number, onlyToken: string | undefined }> = []
  readonly gets: Array<{ deviceId: number, channel: PushChannel }> = []

  set(aci: string, deviceId: number, token: PushToken): void {
    this.rows.set(`${aci}.${deviceId}#${channelOf(token.platform)}`, token)
  }

  async get(aci: string, deviceId: number, channel: PushChannel = 'regular'): Promise<PushToken | undefined> {
    this.gets.push({ deviceId, channel })
    return this.rows.get(`${aci}.${deviceId}#${channel}`)
  }

  async delete(aci: string, deviceId: number, onlyToken?: string): Promise<boolean> {
    this.deletes.push({ aci, deviceId, onlyToken })
    let deleted = false
    for (const channel of ['regular', 'voip'] as const) {
      const key = `${aci}.${deviceId}#${channel}`
      const row = this.rows.get(key)
      if (row === undefined || (onlyToken !== undefined && row.token !== onlyToken)) continue
      deleted = this.rows.delete(key) || deleted
    }
    return deleted
  }
}

/** Wraps a sender and records which token each send targeted, so a test can name the token a wake went to. */
class TokenSpy implements PushSender {
  readonly targets: string[] = []
  constructor(private readonly inner: PushSender) {}
  async send(token: string): Promise<void> {
    this.targets.push(token)
    await this.inner.send(token)
  }
}

/** A sender that always refuses with the given PushSendError. */
class RefusingSender implements PushSender {
  calls = 0
  constructor(private readonly error: PushSendError) {}
  async send(_token: string): Promise<void> {
    this.calls += 1
    throw this.error
  }
}

const wakers: PushWaker[] = []
let app: FastifyInstance | undefined

afterEach(async () => {
  for (const waker of wakers.splice(0)) { waker.stop(); await waker.idle() }
  await app?.close()
  app = undefined
})

interface Harness {
  notifier: MailboxNotifier
  connections: ConnectionRegistry
  tokens: FakeTokens
  fcm: LogPushSender
  apns: LogPushSender
  voip: LogPushSender
  registry: MetricsRegistry
  metrics: PushMetrics
  capture: LogCapture
  waker: PushWaker
  clock: { now: number }
}

function harness(senders?: Partial<PushSenders>): Harness {
  const capture = new LogCapture()
  // The real redacting app logger, so a token that slipped into a log call would be caught as written.
  app = buildApp(testConfig(), { logStream: capture })
  const notifier = new MailboxNotifier()
  const connections = new ConnectionRegistry()
  const tokens = new FakeTokens()
  const fcm = new LogPushSender('fcm')
  const apns = new LogPushSender('apns')
  const voip = new LogPushSender('apns-voip')
  const registry = new MetricsRegistry()
  const metrics = new PushMetrics(registry)
  // A clock the test moves by hand: "within 10 s" holds by construction, not by timing luck.
  const clock = { now: 1_700_000_000_000 }
  const waker = new PushWaker({
    notifier,
    connections,
    pending: { hasPending: async () => false },
    tokens,
    senders: { apns: senders?.apns ?? apns, fcm: senders?.fcm ?? fcm, 'apns-voip': senders?.['apns-voip'] ?? voip },
    metrics,
    logger: app.log,
    now: () => clock.now,
  })
  waker.start()
  wakers.push(waker)
  return { notifier, connections, tokens, fcm, apns, voip, registry, metrics, capture, waker, clock }
}

/** Stand a fake live socket for the device in the registry (has() is all push wake asks). */
function liveSocket(connections: ConnectionRegistry, aci: string, deviceId: number): void {
  const connection = { key: `${aci}.${deviceId}`, aci, deviceId, stop: () => undefined, socket: { close: () => undefined } }
  connections.add(connection as unknown as Parameters<ConnectionRegistry['add']>[0])
}

describe('PushWaker', () => {
  it('sends exactly one data-only wake carrying no field other than wake to an FCM device with no WebSocket (AC1)', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.fcm.wakes).toHaveLength(1)
    expect(Object.keys(h.fcm.wakes[0]?.payload ?? {})).toEqual(['wake'])
    expect(h.fcm.wakes[0]?.payload).toEqual({ wake: '1' })
    expect(h.apns.wakes).toEqual([])
    expect(h.metrics.attempts.value).toBe(1)
    expect(h.metrics.failures.value).toBe(0)
  })

  it('sends no push to a device with a live WebSocket (AC2)', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    liveSocket(h.connections, ACI, 1)
    expect(h.connections.has(ACI, 1)).toBe(true)
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.fcm.wakes).toEqual([])
    expect(h.metrics.attempts.value).toBe(0)
    // Non-vacuous: the same device without the socket IS woken.
    h.connections.closeAll(1000)
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.fcm.wakes).toHaveLength(1)
  })

  it('sends exactly one wake for five envelopes inside 10 s, and the next after the window (AC3)', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'apns', token: APNS_TOKEN })
    for (let i = 0; i < 5; i += 1) {
      h.notifier.notify(ACI, 1)
      h.clock.now += 2_000 - 1
    }
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
    expect(h.apns.wakes[0]?.payload).toEqual({ aps: { 'content-available': 1 } })
    h.clock.now = 1_700_000_000_000 + WAKE_DEBOUNCE_MS
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(2)
  })

  it('debounces per device: another device of the same account is still woken', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.tokens.set(ACI, 2, { platform: 'fcm', token: `${FCM_TOKEN}2` })
    h.notifier.notify(ACI, 1)
    h.notifier.notify(ACI.toUpperCase(), 1)
    h.notifier.notify(ACI, 2)
    await h.waker.idle()
    expect(h.fcm.wakes).toHaveLength(2)
  })

  it('sends nothing for a device that registered no token', async () => {
    const h = harness()
    h.notifier.notify(ACI, 3)
    await h.waker.idle()
    expect(h.fcm.wakes).toEqual([])
    expect(h.metrics.attempts.value).toBe(0)
  })

  it('drops the token row on APNs 410 and warns naming the device, never the token (AC4)', async () => {
    const refusing = new RefusingSender(new PushSendError(410, 'Unregistered', true))
    const h = harness({ apns: refusing })
    h.tokens.set(ACI, 4, { platform: 'apns', token: APNS_TOKEN })
    h.notifier.notify(ACI, 4)
    const line = await h.capture.waitFor('token dropped warn line', (l) => l['msg'] === TOKEN_DROPPED_MESSAGE)
    await h.waker.idle()
    expect(refusing.calls).toBe(1)
    expect(h.tokens.deletes).toEqual([{ aci: ACI, deviceId: 4, onlyToken: APNS_TOKEN }])
    expect(await h.tokens.get(ACI, 4)).toBeUndefined()
    expect(line['level']).toBe(40)
    expect(line).toMatchObject({ aci: ACI, deviceId: 4, platform: 'apns', status: 410, reason: 'Unregistered' })
    expect(h.capture.raw.join('\n')).not.toContain(APNS_TOKEN)
    expect(h.metrics.attempts.value).toBe(1)
    expect(h.metrics.failures.value).toBe(1)
  })

  it('does not delete a fresh token the client registered while the old one was being refused', async () => {
    const refusing = new RefusingSender(new PushSendError(404, 'UNREGISTERED', true))
    const h = harness({ fcm: refusing })
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    const original = refusing.send.bind(refusing)
    refusing.send = async (token) => {
      h.tokens.set(ACI, 1, { platform: 'fcm', token: 'replacement-token' })
      return original(token)
    }
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(await h.tokens.get(ACI, 1)).toEqual({ platform: 'fcm', token: 'replacement-token' })
  })

  it('keeps the token and counts a failure when the provider refuses for any other reason', async () => {
    const h = harness({ fcm: new RefusingSender(new PushSendError(503, 'UNAVAILABLE', false)) })
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.notifier.notify(ACI, 1)
    const line = await h.capture.waitFor('wake failed warn line', (l) => l['msg'] === WAKE_FAILED_MESSAGE)
    expect(line).toMatchObject({ aci: ACI, deviceId: 1, status: 503, reason: 'UNAVAILABLE' })
    expect(h.tokens.deletes).toEqual([])
    expect(h.metrics.failures.value).toBe(1)
    expect(h.capture.raw.join('\n')).not.toContain(FCM_TOKEN)
  })

  it('fails loudly — counted and warned — for a stored token whose platform has no configured sender', async () => {
    const h = harness({ apns: new UnconfiguredPushSender('apns') })
    h.tokens.set(ACI, 1, { platform: 'apns', token: APNS_TOKEN })
    h.notifier.notify(ACI, 1)
    const line = await h.capture.waitFor('unconfigured warn line', (l) => l['msg'] === WAKE_FAILED_MESSAGE)
    expect(line).toMatchObject({ platform: 'apns', reason: UNCONFIGURED_REASON })
    expect(h.metrics.attempts.value).toBe(1)
    expect(h.metrics.failures.value).toBe(1)
    expect(h.tokens.deletes).toEqual([])
  })

  it('serves the attempt and failure counters on the shared registry GET /metrics renders', async () => {
    const h = harness({ fcm: new RefusingSender(new PushSendError(500, 'INTERNAL', false)) })
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    const text = h.registry.render()
    expect(text).toContain('msgr_push_attempts_total 1\n')
    expect(text).toContain('msgr_push_failures_total 1\n')
  })

  it('stops waking after stop()', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.waker.stop()
    expect(h.notifier.allListenerCount).toBe(0)
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.fcm.wakes).toEqual([])
  })
})

// MSGR-8.1-SERVER AC2: a call offer is the one envelope that wakes through
// PushKit (iOS, an apns-voip token) or as FCM's high-priority data-only wake;
// every other envelope, a call answer included, keeps the ordinary wake.
describe('PushWaker call-offer wakes (MSGR-8.1)', () => {
  const noop = (): void => undefined

  function iosDevice(h: Harness, deviceId = 1): void {
    h.tokens.set(ACI, deviceId, { platform: 'apns', token: APNS_TOKEN })
    h.tokens.set(ACI, deviceId, { platform: 'apns-voip', token: VOIP_TOKEN })
  }

  it('sends an offer to an iOS device as exactly one content-free VoIP push to its apns-voip token, and no background wake (AC2)', async () => {
    const recorder = new LogPushSender('apns-voip')
    const h = harness({ 'apns-voip': recorder })
    iosDevice(h)
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    await h.waker.idle()
    expect(recorder.wakes).toEqual([{ platform: 'apns-voip', payload: { aps: {} } }])
    // No alert, sound, badge or data: the aps dictionary is empty and nothing sits beside it.
    expect(Object.keys(recorder.wakes[0]?.payload ?? {})).toEqual(['aps'])
    expect(recorder.wakes[0]?.payload['aps']).toEqual({})
    expect(h.apns.wakes).toEqual([])
    expect(h.metrics.attempts.value).toBe(1)
  })

  it('targets the VoIP token, not the regular one, with the offer', async () => {
    const spy = new TokenSpy(new LogPushSender('apns-voip'))
    const h = harness({ 'apns-voip': spy })
    iosDevice(h)
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    await h.waker.idle()
    expect(spy.targets).toEqual([VOIP_TOKEN])
    expect(h.capture.raw.join('\n')).not.toContain(VOIP_TOKEN)
  })

  it('sends an offer to an FCM device as one high-priority data-only wake (AC2)', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'fcm', token: FCM_TOKEN })
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    await h.waker.idle()
    expect(h.fcm.wakes).toEqual([{ platform: 'fcm', payload: { wake: '1' } }])
    expect(h.voip.wakes).toEqual([])
    // What FcmPushSender sends for that wake: high priority, a data map, no notification block.
    const message = fcmWakeMessage(FCM_TOKEN).message
    expect(message.android.priority).toBe('high')
    expect(Object.keys(message).sort()).toEqual(['android', 'data', 'token'])
  })

  it('sends an answer (an ordinary call envelope) to the same iOS device as the background wake only (AC2)', async () => {
    const h = harness()
    iosDevice(h)
    h.notifier.notify(ACI, 1, noop, 'ordinary')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: { aps: { 'content-available': 1 } } }])
    expect(h.voip.wakes).toEqual([])
    // An ordinary wake never even looks the VoIP token up.
    expect(h.tokens.gets).toEqual([{ deviceId: 1, channel: 'regular' }])
  })

  it('treats a notify with no kind as ordinary (group sends, every pre-MSGR-8.1 caller)', async () => {
    const h = harness()
    iosDevice(h)
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
    expect(h.voip.wakes).toEqual([])
  })

  it('still sends an offer that arrives inside the 10 s window of an ordinary wake, and debounces offers among themselves', async () => {
    const h = harness()
    iosDevice(h)
    h.notifier.notify(ACI, 1)
    h.clock.now += 1_000
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    h.clock.now += 1_000
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    h.notifier.notify(ACI, 1)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
    expect(h.voip.wakes).toHaveLength(1)
  })

  it('sends an offer through the regular token when the device registered no VoIP token', async () => {
    const h = harness()
    h.tokens.set(ACI, 1, { platform: 'apns', token: APNS_TOKEN })
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    await h.waker.idle()
    expect(h.voip.wakes).toEqual([])
    expect(h.apns.wakes).toHaveLength(1)
  })

  it('drops a VoIP token Apple calls unregistered and falls back to the regular token, keeping the regular one', async () => {
    const refusing = new RefusingSender(new PushSendError(410, 'Unregistered', true))
    const h = harness({ 'apns-voip': refusing })
    iosDevice(h, 2)
    h.notifier.notify(ACI, 2, noop, 'call-offer')
    const line = await h.capture.waitFor('VoIP token dropped warn line', (l) => l['msg'] === TOKEN_DROPPED_MESSAGE)
    await h.waker.idle()
    expect(line).toMatchObject({ aci: ACI, deviceId: 2, platform: 'apns-voip', status: 410 })
    expect(h.tokens.deletes).toEqual([{ aci: ACI, deviceId: 2, onlyToken: VOIP_TOKEN }])
    expect(await h.tokens.get(ACI, 2, 'voip')).toBeUndefined()
    expect(await h.tokens.get(ACI, 2)).toEqual({ platform: 'apns', token: APNS_TOKEN })
    expect(h.apns.wakes).toHaveLength(1)
    expect(h.metrics.attempts.value).toBe(2)
    expect(h.metrics.failures.value).toBe(1)
    expect(h.capture.raw.join('\n')).not.toContain(VOIP_TOKEN)
  })

  it('counts and warns, without falling back, when the VoIP push fails for any other reason', async () => {
    const h = harness({ 'apns-voip': new UnconfiguredPushSender('apns-voip') })
    iosDevice(h)
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    const line = await h.capture.waitFor('VoIP wake failed warn line', (l) => l['msg'] === WAKE_FAILED_MESSAGE)
    await h.waker.idle()
    expect(line).toMatchObject({ aci: ACI, deviceId: 1, platform: 'apns-voip', reason: UNCONFIGURED_REASON })
    expect(h.metrics.failures.value).toBe(1)
    expect(h.apns.wakes).toEqual([])
    expect(h.tokens.deletes).toEqual([])
    expect(h.capture.raw.join('\n')).not.toContain(VOIP_TOKEN)
  })

  it('sends no offer push to a device with a live WebSocket', async () => {
    const h = harness()
    iosDevice(h)
    liveSocket(h.connections, ACI, 1)
    h.notifier.notify(ACI, 1, noop, 'call-offer')
    await h.waker.idle()
    expect(h.voip.wakes).toEqual([])
    expect(h.metrics.attempts.value).toBe(0)
  })
})
