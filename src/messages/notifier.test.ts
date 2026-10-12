import { describe, expect, it } from 'vitest'
import { MailboxNotifier } from './notifier.js'

const ACI = '3f9a1c2d-4b5e-4c6d-8e7f-90a1b2c3d4e5'

describe('MailboxNotifier', () => {
  it('tells only the addressed device its listeners, with no payload', () => {
    const notifier = new MailboxNotifier()
    const calls: unknown[][] = []
    notifier.subscribe(ACI, 1, (...args: unknown[]) => calls.push(['d1', ...args]))
    notifier.subscribe(ACI, 2, (...args: unknown[]) => calls.push(['d2', ...args]))
    notifier.notify(ACI.toUpperCase(), 1)
    expect(calls).toEqual([['d1']])
  })

  it('tells every-device listeners the address of each notified device, after the per-device ones (MSGR-1.8)', () => {
    const notifier = new MailboxNotifier()
    const order: string[] = []
    notifier.subscribe(ACI, 1, () => order.push('device'))
    const off = notifier.subscribeAll((aci, deviceId) => order.push(`all:${aci}.${deviceId}`))
    expect(notifier.allListenerCount).toBe(1)
    notifier.notify(ACI, 1)
    // A device nobody listens to individually (offline) still reaches the every-device listener.
    notifier.notify(ACI, 7)
    expect(order).toEqual(['device', `all:${ACI}.1`, `all:${ACI}.7`])
    off()
    notifier.notify(ACI, 1)
    expect(order).toHaveLength(4)
    expect(notifier.allListenerCount).toBe(0)
  })

  it('isolates a throwing every-device listener: the others still run and onError gets the error', () => {
    const notifier = new MailboxNotifier()
    const errors: unknown[] = []
    let reached = false
    notifier.subscribeAll(() => {
      throw new Error('boom')
    })
    notifier.subscribeAll(() => {
      reached = true
    })
    notifier.notify(ACI, 1, (err) => errors.push(err))
    expect(reached).toBe(true)
    expect(errors).toHaveLength(1)
  })

  it('hands every-device listeners the wake kind, ordinary by default, and per-device listeners still nothing (MSGR-8.1)', () => {
    const notifier = new MailboxNotifier()
    const device: unknown[][] = []
    const all: unknown[][] = []
    notifier.subscribe(ACI, 1, (...args: unknown[]) => device.push(args))
    notifier.subscribeAll((...args: unknown[]) => all.push(args))
    notifier.notify(ACI, 1)
    notifier.notify(ACI, 1, () => undefined, 'call-offer')
    expect(all).toEqual([[ACI, 1, 'ordinary'], [ACI, 1, 'call-offer']])
    expect(device).toEqual([[], []])
  })
})
