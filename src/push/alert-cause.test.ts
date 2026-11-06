import { afterEach, describe, expect, it, vi } from 'vitest'
import { MailboxNotifier } from '../messages/notifier.js'
import { wakeKindOf } from '../messages/routes.js'
import { MetricsRegistry } from '../metrics/registry.js'
import { buildApp } from '../server/app.js'
import { testConfig } from '../testing/fixtures.js'
import { LogCapture } from '../testing/log-capture.js'
import { PushMetrics } from './metrics.js'
import { APNS_ALERT_PAYLOAD, LogPushSender } from './push-sender.js'
import type { PushChannel, PushToken } from './token-store.js'
import { SOCKET_ACK_GRACE_MS, WAKE_DEBOUNCE_MS, PushWaker } from './wake.js'

// MSGR-1.17-SERVER: typing on Desktop raised a "New message" alert on the phone. Desktop sends an own-device sync
// envelope after every typing pause; the relay woke the phone for it and decided the ALERT payload from whether ANY
// prekey/ciphertext row was pending, never from what caused the wake. With one older message undrained, every
// typing pause re-alerted (the collapse id replaces the banner and plays the sound again). An alert now leaves only
// for a wake whose cause included a prekey/ciphertext envelope.

const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const BACKGROUND = { aps: { 'content-available': 1 } }
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
})

/** An opted-in iPhone whose mailbox already holds an older, already-alerted ciphertext that it has not drained. */
function harness(
  connected: boolean,
  hasPending: (aci: string, deviceId: number, alertOnly?: boolean) => Promise<boolean> = async () => true,
) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const app = buildApp(testConfig(), { logStream: new LogCapture() })
  const notifier = new MailboxNotifier()
  const apns = new LogPushSender('apns')
  const waker = new PushWaker({
    notifier,
    connections: { has: () => connected },
    pending: { hasPending },
    tokens: {
      get: async (_aci: string, _id: number, channel: PushChannel = 'regular'): Promise<PushToken | undefined> =>
        channel === 'regular' ? { platform: 'apns', token: 'ab'.repeat(32), alertNotifications: true } : undefined,
      delete: async () => false,
    },
    senders: { apns, fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') },
    metrics: new PushMetrics(new MetricsRegistry()),
    logger: app.log,
    now: () => Date.now(),
  })
  waker.start()
  cleanups.push(async () => { waker.stop(); await waker.idle(); await app.close() })
  // The kind PUT /v1/messages derives from the wire envelope type, so the signal is the one the route sends.
  const notify = (type: string): void => notifier.notify(ACI, 1, () => undefined, wakeKindOf({ type }))
  return { notify, apns, waker }
}

describe('an alert push leaves only for a wake caused by a prekey/ciphertext envelope (MSGR-1.17-SERVER)', () => {
  it('a sync envelope stored for an offline device with an older ciphertext pending sends the background wake (AC1)', async () => {
    const h = harness(false)
    h.notify('sync')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
  })

  it('a receipt envelope stored for the same offline device is a background wake too', async () => {
    const h = harness(false)
    h.notify('receipt')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
  })

  it('a ciphertext envelope for the offline device still alerts exactly as before (AC3)', async () => {
    const h = harness(false)
    h.notify('ciphertext')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('the ACK-grace recheck after only sync and receipt mail sends a background wake (AC2, red before the fix)', async () => {
    const h = harness(true)
    h.notify('sync')
    h.notify('receipt')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
  })

  it('the ACK-grace recheck alerts when a ciphertext arrived during the grace, whatever came after it (AC2)', async () => {
    const h = harness(true)
    h.notify('sync')
    h.notify('ciphertext')
    h.notify('receipt')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('a ciphertext arriving during the pending-mail read is not lost to the read it raced', async () => {
    let resolveRead: (value: boolean) => void = () => undefined
    const reading = new Promise<boolean>((resolve) => { resolveRead = resolve })
    let reads = 0
    const h = harness(true, () => { reads += 1; return reads === 1 ? reading : Promise.resolve(true) })
    h.notify('sync')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    h.notify('ciphertext')
    resolveRead(false)
    await h.waker.idle()
    expect(reads).toBeGreaterThanOrEqual(2)
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('a drained alertable read does not make a later sync-only recheck alert', async () => {
    let resolveRead: (value: boolean) => void = () => undefined
    const reading = new Promise<boolean>((resolve) => { resolveRead = resolve })
    let reads = 0
    const h = harness(true, () => { reads += 1; return reads === 1 ? reading : Promise.resolve(true) })
    h.notify('ciphertext')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    // The ciphertext was drained (the first read is empty); only a sync arrived while it ran.
    h.notify('sync')
    resolveRead(false)
    await h.waker.idle()
    expect(reads).toBe(2)
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
  })

  it('a pending-check failure falls back to the kind that arrived during the grace', async () => {
    // The recheck's read fails; deliver's alert-only read (alertOnly = true) still answers, as after a transient blip.
    const recheckFails = async (_aci: string, _id: number, alertOnly = false): Promise<boolean> => {
      if (!alertOnly) throw new Error('database unavailable')
      return true
    }
    const synced = harness(true, recheckFails)
    synced.notify('sync')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await synced.waker.idle()
    expect(synced.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
    await cleanups.splice(0)[0]?.()
    const messaged = harness(true, recheckFails)
    messaged.notify('ciphertext')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await messaged.waker.idle()
    expect(messaged.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('typing pauses on Desktop (sync every few seconds) never re-alert after the one message alert', async () => {
    const h = harness(false)
    h.notify('ciphertext')
    await h.waker.idle()
    for (let i = 0; i < 6; i += 1) {
      await vi.advanceTimersByTimeAsync(3_000)
      h.notify('sync')
      await h.waker.idle()
    }
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS)
    await h.waker.idle()
    expect(h.apns.wakes[0]).toEqual({ platform: 'apns', payload: APNS_ALERT_PAYLOAD })
    expect(h.apns.wakes.length).toBeGreaterThan(1)
    expect(h.apns.wakes.slice(1).every((w) => JSON.stringify(w.payload) === JSON.stringify(BACKGROUND))).toBe(true)
  })

  it('a ciphertext inside the debounce window after a sync wake makes the trailing recheck alert', async () => {
    // The trailing alert alone would pass on the old code for the wrong reason (any pending ciphertext alerted);
    // what pins the strongest-kind accumulation is that the sync wake before it stayed silent.
    const h = harness(false)
    h.notify('sync')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: BACKGROUND }])
    await vi.advanceTimersByTimeAsync(1_000)
    h.notify('ciphertext')
    h.notify('sync')
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([
      { platform: 'apns', payload: BACKGROUND },
      { platform: 'apns', payload: APNS_ALERT_PAYLOAD },
    ])
  })
})
