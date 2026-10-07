import { describe, expect, it } from 'vitest'
import { MAX_TRACKED_BUCKETS, RATE_LIMIT_WINDOW_SECONDS, TokenBuckets } from './rate-limit.js'

/** A clock the test moves by hand. */
function fakeClock(start = 1_000_000): { now: () => number, advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

describe('TokenBuckets', () => {
  it('AC5 math: 600 per minute allows 600 at once and refuses the 601st', () => {
    const clock = fakeClock()
    const buckets = new TokenBuckets(600, clock.now)
    for (let i = 0; i < 600; i += 1) expect(buckets.take('acct').allowed, `request ${i + 1}`).toBe(true)
    const refused = buckets.take('acct')
    expect(refused).toEqual({ allowed: false, retryAfter: 1 })
  })

  it('refills continuously at capacity per window, lazily on access', () => {
    const clock = fakeClock()
    const buckets = new TokenBuckets(60, clock.now)
    for (let i = 0; i < 60; i += 1) buckets.take('k')
    expect(buckets.take('k').allowed).toBe(false)
    // 60 per minute is one token a second.
    clock.advance(999)
    expect(buckets.take('k').allowed).toBe(false)
    clock.advance(1)
    expect(buckets.take('k').allowed).toBe(true)
    expect(buckets.take('k').allowed).toBe(false)
    // A full window refills to capacity and never beyond it.
    clock.advance(RATE_LIMIT_WINDOW_SECONDS * 1000 * 5)
    for (let i = 0; i < 60; i += 1) expect(buckets.take('k').allowed).toBe(true)
    expect(buckets.take('k').allowed).toBe(false)
  })

  it('reports retryAfter as whole seconds until the next token, at least 1', () => {
    const clock = fakeClock()
    const buckets = new TokenBuckets(2, clock.now) // one token per 30 s
    buckets.take('k')
    buckets.take('k')
    expect(buckets.take('k')).toEqual({ allowed: false, retryAfter: 30 })
    clock.advance(10_500)
    expect(buckets.take('k')).toEqual({ allowed: false, retryAfter: 20 })
  })

  it('keeps one bucket per key', () => {
    const buckets = new TokenBuckets(1, fakeClock().now)
    expect(buckets.take('a').allowed).toBe(true)
    expect(buckets.take('a').allowed).toBe(false)
    expect(buckets.take('b').allowed).toBe(true)
  })

  it('prunes only idle, fully refilled buckets once the tracking bound is reached', () => {
    const clock = fakeClock()
    const buckets = new TokenBuckets(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS - 1; i += 1) buckets.take(`idle-${i}`)
    // Two windows, so float rounding cannot leave an idle bucket a hair short of full.
    clock.advance(RATE_LIMIT_WINDOW_SECONDS * 1000 * 2)
    buckets.take('busy') // drained, recent: must survive the prune
    expect(buckets.size).toBe(MAX_TRACKED_BUCKETS)
    buckets.take('newcomer')
    expect(buckets.size).toBe(2)
    expect(buckets.take('busy').allowed).toBe(false)
  })
})
