import { describe, expect, it } from 'vitest'
import { MAX_TRACKED_BUCKETS, TokenBuckets } from './rate-limit.js'
import { SLIDING_WINDOW_MS, SlidingWindowLimiter } from './sliding-window.js'

/** A clock the test moves by hand. */
function fakeClock(start = 1_000_000): { now: () => number, advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

describe('SlidingWindowLimiter', () => {
  it('admits 2 per minute and refuses a third ANYWHERE inside the minute (MSGR-2.3-SERVER)', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(2, clock.now)
    expect(limiter.take('acct').allowed).toBe(true)
    clock.advance(1_000)
    expect(limiter.take('acct').allowed).toBe(true)
    // 45 s after the first: a token bucket at 2/min has refilled a token by now; the window has not moved on.
    clock.advance(44_000)
    expect(limiter.take('acct')).toEqual({ allowed: false, retryAfter: 15 })
    clock.advance(14_999)
    expect(limiter.take('acct')).toEqual({ allowed: false, retryAfter: 1 })
    // The first request ages out at exactly one window.
    clock.advance(1)
    expect(limiter.take('acct').allowed).toBe(true)
    expect(limiter.take('acct').allowed).toBe(false)
  })

  it('takes the window length as a parameter: 100 per hour, the 101st refused until the oldest ages out (MSGR-5.1-SERVER)', () => {
    const clock = fakeClock()
    const hour = 3_600_000
    const limiter = new SlidingWindowLimiter(100, clock.now, hour)
    for (let i = 0; i < 100; i += 1) {
      expect(limiter.take('acct').allowed, `request ${i + 1}`).toBe(true)
      clock.advance(30_000)
    }
    // 50 minutes in: the default 60 s window would have long admitted again.
    expect(limiter.take('acct')).toEqual({ allowed: false, retryAfter: 600 })
    clock.advance(599_999)
    expect(limiter.take('acct')).toEqual({ allowed: false, retryAfter: 1 })
    clock.advance(1)
    expect(limiter.take('acct').allowed).toBe(true)
    expect(limiter.take('acct').allowed).toBe(false)
  })

  it('keeps SLIDING_WINDOW_MS as the default window', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now)
    expect(limiter.take('k').allowed).toBe(true)
    clock.advance(SLIDING_WINDOW_MS)
    expect(limiter.take('k').allowed).toBe(true)
  })

  it('is stricter than a 2/min TokenBuckets, which would admit the third at 30 s', () => {
    const clock = fakeClock()
    const window = new SlidingWindowLimiter(2, clock.now)
    const bucket = new TokenBuckets(2, clock.now)
    for (let i = 0; i < 2; i += 1) {
      window.take('k')
      bucket.take('k')
    }
    clock.advance(30_000)
    expect(bucket.take('k').allowed).toBe(true)
    expect(window.take('k').allowed).toBe(false)
  })

  it('refused requests do not extend the window', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now)
    limiter.take('k')
    for (let i = 0; i < 5; i += 1) {
      clock.advance(10_000)
      expect(limiter.take('k').allowed).toBe(false)
    }
    clock.advance(SLIDING_WINDOW_MS - 50_000)
    expect(limiter.take('k').allowed).toBe(true)
  })

  it('keeps one window per key', () => {
    const limiter = new SlidingWindowLimiter(1, fakeClock().now)
    expect(limiter.take('a').allowed).toBe(true)
    expect(limiter.take('a').allowed).toBe(false)
    expect(limiter.take('b').allowed).toBe(true)
  })

  it('prunes only keys whose requests all aged out once the tracking bound is reached', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS - 1; i += 1) limiter.take(`idle-${i}`)
    clock.advance(SLIDING_WINDOW_MS)
    limiter.take('busy')
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
    limiter.take('newcomer')
    expect(limiter.size).toBe(2)
    expect(limiter.take('busy').allowed).toBe(false)
  })

  it('never tracks more than MAX_TRACKED_BUCKETS keys, even when every key is still live (MSGR-11.2-SERVER)', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS; i += 1) limiter.take(`live-${i}`)
    limiter.take('newcomer')
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
    // The least-recently admitted key lost its window; the next-oldest and the newcomer kept theirs.
    expect(limiter.take('live-0').allowed).toBe(true)
    expect(limiter.take('live-2').allowed).toBe(false)
    expect(limiter.take('newcomer').allowed).toBe(false)
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
  })

  it('evicts by most recent ADMITTED hit, so a re-admitted key outlives later-first-seen keys (MSGR-11.2-SERVER)', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(2, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS - 1; i += 1) limiter.take(`k${i}`)
    clock.advance(1)
    expect(limiter.take('k0').allowed).toBe(true)
    limiter.take('busy')
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
    limiter.take('newcomer')
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
    // k0 kept both hits, so a third inside the window is refused.
    expect(limiter.take('k0').allowed).toBe(false)
    // k1 was evicted: it starts a fresh window and gets its full budget of 2 again.
    expect(limiter.take('k1').allowed).toBe(true)
    expect(limiter.take('k1').allowed).toBe(true)
  })

  it('a refused request does not move its key away from the eviction end (MSGR-11.2-SERVER)', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS; i += 1) limiter.take(`live-${i}`)
    clock.advance(1)
    expect(limiter.take('live-0').allowed).toBe(false)
    limiter.take('newcomer')
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS)
    expect(limiter.take('live-1').allowed).toBe(false)
    expect(limiter.take('live-0').allowed).toBe(true)
  })

  it('past the cap with every key live on a 1-hour window, a new key never scans the tracked map (MSGR-11.6-SERVER)', () => {
    // The attachment limiter's exact shape (src/attachments/routes.ts): 100/hour, per account,
    // evictLiveKeys false. MSGR-5.1-SERVER review: once >100k accounts uploaded inside the hour,
    // the old prune() re-scanned the whole map on EVERY new uploader and freed nothing. Making
    // room must stop at the first live key instead of iterating the map.
    const clock = fakeClock()
    const hourMs = 3_600_000
    const limiter = new SlidingWindowLimiter(100, clock.now, hourMs, { evictLiveKeys: false })
    for (let i = 0; i < MAX_TRACKED_BUCKETS; i += 1) limiter.take(`acct-${i}`)
    clock.advance(hourMs - 1)
    const tracked = (limiter as unknown as { entries: Map<string, unknown> }).entries
    const scan = (): never => { throw new Error('a new key scanned the tracked map') }
    for (const name of ['entries', 'keys', 'values', 'forEach'] as const) {
      Object.defineProperty(tracked, name, { value: scan })
    }
    Object.defineProperty(tracked, Symbol.iterator, { value: scan })
    for (let i = 0; i < 1_000; i += 1) expect(limiter.take(`newcomer-${i}`).allowed).toBe(true)
    // Every live window survived (no eviction for a per-account cap) and the newcomers were added.
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS + 1_000)
    expect(limiter.take('acct-0').allowed).toBe(true)
  })

  it('with evictLiveKeys false, keeps every live key past the cap but still sweeps stale ones (MSGR-11.2-SERVER review)', () => {
    const clock = fakeClock()
    const limiter = new SlidingWindowLimiter(1, clock.now, SLIDING_WINDOW_MS, { evictLiveKeys: false })
    for (let i = 0; i < MAX_TRACKED_BUCKETS; i += 1) limiter.take(`acct-${i}`)
    limiter.take('newcomer')
    // No live window was dropped: the map grew instead, and the oldest account is still refused.
    expect(limiter.size).toBe(MAX_TRACKED_BUCKETS + 1)
    expect(limiter.take('acct-0').allowed).toBe(false)
    clock.advance(SLIDING_WINDOW_MS)
    limiter.take('late')
    // Everything aged out, so making room swept the whole stale prefix.
    expect(limiter.size).toBe(1)
  })
})
