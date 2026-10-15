import { afterEach, describe, expect, it, vi } from 'vitest'
import { MailboxNotifier } from '../messages/notifier.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { testConfig } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'
import { PushMetrics } from './metrics.js'
import { LogPushSender } from './push-sender.js'
import { PushWaker } from './wake.js'

const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
})

function harness(hasPending: () => Promise<boolean>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const capture = new LogCapture()
  const app = buildApp(testConfig(), { logStream: capture })
  const notifier = new MailboxNotifier()
  const apns = new LogPushSender('apns')
  const voip = new LogPushSender('apns-voip')
  const deps = {
    notifier,
    connections: { has: () => true },
    pending: { hasPending },
    tokens: { get: async (_aci: string, _id: number, channel: 'regular' | 'voip' = 'regular') => ({ platform: channel === 'voip' ? 'apns-voip' as const : 'apns' as const, token: 'ab'.repeat(32) }), delete: async () => false },
    senders: { apns, fcm: new LogPushSender('fcm'), 'apns-voip': voip },
    metrics: new PushMetrics(new MetricsRegistry()),
    logger: app.log,
    now: () => Date.now(),
  }
  const waker = new PushWaker(deps)
  waker.start()
  cleanups.push(async () => { waker.stop(); await waker.idle(); await app.close() })
  return { notifier, apns, voip, waker, capture }
}

describe('a socket registration is not proof of message receipt', () => {
  it('wakes an unacknowledged iOS mailbox once for a burst despite a registered socket', async () => {
    const h = harness(async () => true)
    for (let i = 0; i < 5; i += 1) h.notifier.notify(ACI, 1)
    expect(h.apns.wakes).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: { aps: { 'content-available': 1 } } }])
  })

  it('does not wake a healthy socket that ACKs before its grace ends', async () => {
    let pending = true
    const h = harness(async () => pending)
    h.notifier.notify(ACI, 1)
    pending = false
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(0)
  })

  it('cancels a deferred wake when stopped', async () => {
    const h = harness(async () => true)
    h.notifier.notify(ACI, 1)
    h.waker.stop()
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(0)
  })

  it('sends a content-free fallback when its pending-mail check fails', async () => {
    const h = harness(async () => { throw new Error('database unavailable') })
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
  })

  it('does not swallow a new mail signal that races an older empty mailbox read', async () => {
    let resolveRead: (value: boolean) => void = () => undefined
    const reading = new Promise<boolean>((resolve) => { resolveRead = resolve })
    let reads = 0
    const h = harness(async () => { reads += 1; return reads === 1 ? reading : true })
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    h.notifier.notify(ACI, 1)
    resolveRead(false)
    await h.waker.idle()
    expect(reads).toBe(2)
    expect(h.apns.wakes).toHaveLength(1)
  })

  it('does not lose mail arriving between an empty read and deferred-check cleanup', async () => {
    let resolveRead: (value: boolean) => void = () => undefined
    const reading = new Promise<boolean>((resolve) => { resolveRead = resolve })
    let reads = 0
    const h = harness(() => { reads += 1; return reads === 1 ? reading : Promise.resolve(true) })
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    resolveRead(false)
    queueMicrotask(() => h.notifier.notify(ACI, 1))
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(reads).toBe(2)
    expect(h.apns.wakes).toHaveLength(1)
  })


  it('rechecks newly pending mail at the debounce boundary after the prior wake already drained', async () => {
    let pending = true
    const h = harness(async () => pending)
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
    pending = false
    await vi.advanceTimersByTimeAsync(1_000)
    pending = true
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(h.apns.wakes).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(7_000)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(2)
  })

  it('never infers a PushKit call from generic mail left after a connected offer was ACKed', async () => {
    const h = harness(async () => true)
    h.notifier.notify(ACI, 1, () => undefined, 'call-offer')
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: { aps: { 'content-available': 1 } } }])
    expect(h.voip.wakes).toHaveLength(0)
  })


  it('an old running check cannot send or erase the replacement after stop and restart', async () => {
    let resolveRead: (value: boolean) => void = () => undefined
    const reading = new Promise<boolean>((resolve) => { resolveRead = resolve })
    let reads = 0
    const h = harness(() => { reads += 1; return reads === 1 ? reading : Promise.resolve(true) })
    h.notifier.notify(ACI, 1)
    await vi.advanceTimersByTimeAsync(2_000)
    h.waker.stop()
    h.waker.start()
    h.notifier.notify(ACI, 1)
    resolveRead(true)
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(2_000)
    await h.waker.idle()
    expect(reads).toBe(2)
    expect(h.apns.wakes).toHaveLength(1)
  })

})
