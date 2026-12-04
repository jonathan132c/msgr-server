import { describe, expect, it } from 'vitest'
import { ConnectionRegistry, UNLINKED_DEVICE_TOMBSTONE_MS } from './websocket.js'

// Split from websocket.test.ts (file-size gate): ConnectionRegistry unit tests, no socket or database.

describe('ConnectionRegistry.closeDevice (MSGR-7.1)', () => {
  it('is false and closes nothing for a device without a live socket', () => {
    const registry = new ConnectionRegistry()
    expect(registry.closeDevice('7c3f2a0e-1b2c-4d5e-8f90-123456789abc', 2, 4403, 'device unlinked')).toBe(false)
    expect(registry.size).toBe(0)
  })

  // The idle sweep calls closeDevice once per swept device, so a purge that
  // walks every tombstone makes one sweep O(N^2) (ticket MSGR-11.4-SERVER).
  const SWEPT_ACI = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
  const key = (deviceId: number): string => `${SWEPT_ACI}.${deviceId}`

  /** Swap the registry's private tombstone map for one that counts the entries its purge walks. */
  function instrument(registry: ConnectionRegistry): CountingMap {
    const counting = new CountingMap()
    Object.defineProperty(registry, 'unlinked', { value: counting })
    return counting
  }

  it('purges expired tombstones without walking the live ones (amortized O(1) per call)', () => {
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    for (let deviceId = 1; deviceId <= 1000; deviceId += 1) registry.closeDevice(SWEPT_ACI, deviceId, 4403)
    expect(tombstones.size).toBe(1000)
    tombstones.visited = 0
    registry.closeDevice(SWEPT_ACI, 1001, 4403)
    expect(tombstones.visited).toBeLessThanOrEqual(1)
    expect(tombstones.size).toBe(1001)
  })

  it('still purges every expired tombstone, so the map stays bounded', () => {
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    registry.closeDevice(SWEPT_ACI, 2, 4403)
    t = UNLINKED_DEVICE_TOMBSTONE_MS + 1
    registry.closeDevice(SWEPT_ACI, 3, 4403)
    expect([...tombstones.keys()]).toEqual([key(3)])
  })

  it('moves a re-unlinked device to the tail, so an earlier-expiring tombstone behind it is still purged', () => {
    const ttl = UNLINKED_DEVICE_TOMBSTONE_MS
    let t = 0
    const registry = new ConnectionRegistry(() => t)
    const tombstones = instrument(registry)
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    t = ttl / 2
    registry.closeDevice(SWEPT_ACI, 2, 4403)
    t = (ttl * 2) / 3
    registry.closeDevice(SWEPT_ACI, 1, 4403)
    // Device 2 expired at 1.5 ttl; device 1's second tombstone lives until ~1.67 ttl.
    t = ttl * 1.6
    registry.closeDevice(SWEPT_ACI, 3, 4403)
    expect([...tombstones.keys()]).toEqual([key(1), key(3)])
  })
})

/** A Map that counts the entries iteration yields, so a test can pin how much of it a purge walks. */
class CountingMap extends Map<string, { seq: number, code: number, reason: string, expires: number }> {
  visited = 0

  override *[Symbol.iterator](): MapIterator<[string, { seq: number, code: number, reason: string, expires: number }]> {
    for (const entry of super.entries()) {
      this.visited += 1
      yield entry
    }
  }

  override entries(): MapIterator<[string, { seq: number, code: number, reason: string, expires: number }]> {
    return this[Symbol.iterator]()
  }
}
