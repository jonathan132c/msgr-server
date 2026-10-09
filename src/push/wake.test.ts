import { afterEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { ConnectionRegistry } from '../delivery/websocket.js'
import { MailboxNotifier } from '../messages/notifier.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { LogCapture } from '../testing/log-capture.js'
import { testConfig } from '../testing/fixtures.js'
import { PushMetrics } from './metrics.js'
import { LogPushSender, PushSendError, UNCONFIGURED_REASON, UnconfiguredPushSender } from './push-sender.js'
import type { PushSender, PushSenders } from './push-sender.js'
import type { PushToken, PushTokenLookup } from './token-store.js'
import { TOKEN_DROPPED_MESSAGE, WAKE_DEBOUNCE_MS, WAKE_FAILED_MESSAGE, PushWaker } from './wake.js'

const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const FCM_TOKEN = 'fcm-device-token_SECRET-ish:0123456789'
const APNS_TOKEN = 'ab'.repeat(32)

/** An in-memory token table: get/delete only, like the wake path uses. */
class FakeTokens implements PushTokenLookup {
  readonly rows = new Map<string, PushToken>()
  readonly deletes: Array<{ aci: string, deviceId: number, onlyToken: string | undefined }> = []

  set(aci: string, deviceId: number, token: PushToken): void {
    this.rows.set(`${aci}.${deviceId}`, token)
  }

  async get(aci: string, deviceId: number): Promise<PushToken | undefined> {
    return this.rows.get(`${aci}.${deviceId}`)
  }

  async delete(aci: string, deviceId: number, onlyToken?: string): Promise<boolean> {
    this.deletes.push({ aci, deviceId, onlyToken })
    const key = `${aci}.${deviceId}`
    const row = this.rows.get(key)
    if (row === undefined || (onlyToken !== undefined && row.token !== onlyToken)) return false
    return this.rows.delete(key)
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

let app: FastifyInstance | undefined

afterEach(async () => {
  await app?.close()
  app = undefined
})

interface Harness {
  notifier: MailboxNotifier
  connections: ConnectionRegistry
  tokens: FakeTokens
  fcm: LogPushSender
  apns: LogPushSender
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
  const registry = new MetricsRegistry()
  const metrics = new PushMetrics(registry)
  // A clock the test moves by hand: "within 10 s" holds by construction, not by timing luck.
  const clock = { now: 1_700_000_000_000 }
  const waker = new PushWaker({
    notifier,
    connections,
    tokens,
    senders: { apns: senders?.apns ?? apns, fcm: senders?.fcm ?? fcm },
    metrics,
    logger: app.log,
    now: () => clock.now,
  })
  waker.start()
  return { notifier, connections, tokens, fcm, apns, registry, metrics, capture, waker, clock }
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
