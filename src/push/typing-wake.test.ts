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

// MSGR-5.16-SERVER: typing in a conversation alerted the recipient before any message was sent. A typing envelope
// woke the device like any mail, and the wake turned into a generic "New message" alert on an opted-in iPhone
// whenever an older message envelope was still queued. These pin the send ATTEMPT, not the payload: a wake that
// goes out at all is what the AC forbids.

const ACI = '5d2e8f1a-0b3c-4d5e-9f60-7a8b9c0d1e2f'
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
})

/** An opted-in iPhone whose mailbox already holds an unread message envelope, as in the reported repro. */
function harness(connected: boolean) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const app = buildApp(testConfig(), { logStream: new LogCapture() })
  const notifier = new MailboxNotifier()
  const apns = new LogPushSender('apns')
  const lookups: PushChannel[] = []
  const pendingChecks: boolean[] = []
  const waker = new PushWaker({
    notifier,
    connections: { has: () => connected },
    pending: { hasPending: async (_aci, _deviceId, alertOnly = false) => { pendingChecks.push(alertOnly); return true } },
    tokens: {
      get: async (_aci: string, _id: number, channel: PushChannel = 'regular'): Promise<PushToken | undefined> => {
        lookups.push(channel)
        return channel === 'regular' ? { platform: 'apns', token: 'ab'.repeat(32), alertNotifications: true } : undefined
      },
      delete: async () => false,
    },
    senders: { apns, fcm: new LogPushSender('fcm'), 'apns-voip': new LogPushSender('apns-voip') },
    metrics: new PushMetrics(new MetricsRegistry()),
    logger: app.log,
    now: () => Date.now(),
  })
  waker.start()
  cleanups.push(async () => { waker.stop(); await waker.idle(); await app.close() })
  // The route derives the kind from the wire envelope, so the signal under test is the one PUT /v1/messages sends.
  const notify = (type: string): void => notifier.notify(ACI, 1, () => undefined, wakeKindOf({ type }))
  return { notify, apns, lookups, pendingChecks, waker }
}

describe('a typing indicator never wakes or alerts the recipient (MSGR-5.16-SERVER)', () => {
  it('an offline device gets no token lookup and no send for typing, and exactly one alert once a message is sent', async () => {
    const h = harness(false)
    h.notify('typing')
    await h.waker.idle()
    expect(h.lookups).toEqual([])
    expect(h.apns.wakes).toEqual([])
    h.notify('ciphertext')
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('a registered but suspended socket arms no ACK-grace recheck for typing; a message still wakes after the grace', async () => {
    const h = harness(true)
    h.notify('typing')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await h.waker.idle()
    expect(h.pendingChecks).toEqual([])
    expect(h.apns.wakes).toEqual([])
    h.notify('prekey')
    await vi.advanceTimersByTimeAsync(SOCKET_ACK_GRACE_MS)
    await h.waker.idle()
    expect(h.apns.wakes).toEqual([{ platform: 'apns', payload: APNS_ALERT_PAYLOAD }])
  })

  it('typing inside the debounce window after a message alert arms no trailing recheck that would alert again', async () => {
    const h = harness(false)
    h.notify('ciphertext')
    await h.waker.idle()
    expect(h.apns.wakes).toHaveLength(1)
    const checksAfterAlert = h.pendingChecks.length
    h.notify('typing')
    await vi.advanceTimersByTimeAsync(WAKE_DEBOUNCE_MS)
    await h.waker.idle()
    expect(h.pendingChecks).toHaveLength(checksAfterAlert)
    expect(h.apns.wakes).toHaveLength(1)
  })
})
