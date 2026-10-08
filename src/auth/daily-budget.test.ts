import { describe, expect, it, vi } from 'vitest'
import { DAY_MS, DailyBudgets } from './daily-budget.js'
import { MAX_TRACKED_BUCKETS } from './rate-limit.js'

/** A clock the test moves by hand, starting at a UTC midnight. */
function fakeClock(start = Date.UTC(2026, 9, 7)): { now: () => number, advance: (ms: number) => void } {
  let t = start
  return { now: () => t, advance: (ms) => { t += ms } }
}

describe('DailyBudgets', () => {
  it('spends a weighted amount: 20 batches of 1,000 hashes fit 20,000/day and the next hash does not', () => {
    const budgets = new DailyBudgets(20_000, fakeClock().now)
    for (let i = 0; i < 20; i += 1) expect(budgets.take('acct', 1_000).allowed, `batch ${i + 1}`).toBe(true)
    expect(budgets.used('acct')).toBe(20_000)
    expect(budgets.take('acct', 1).allowed).toBe(false)
  })

  it('refuses an overrunning batch whole and spends nothing, so a smaller batch still fits', () => {
    const budgets = new DailyBudgets(1_500, fakeClock().now)
    expect(budgets.take('acct', 1_000).allowed).toBe(true)
    expect(budgets.take('acct', 1_000).allowed).toBe(false)
    expect(budgets.used('acct')).toBe(1_000)
    expect(budgets.take('acct', 500).allowed).toBe(true)
  })

  it('reports retryAfter as whole seconds to the next 00:00 UTC and resets there', () => {
    const clock = fakeClock()
    const budgets = new DailyBudgets(10, clock.now)
    budgets.take('k', 10)
    clock.advance(DAY_MS - 90_500) // 23:58:29.5 UTC
    expect(budgets.take('k', 1)).toEqual({ allowed: false, retryAfter: 91 })
    clock.advance(90_499)
    expect(budgets.take('k', 1)).toEqual({ allowed: false, retryAfter: 1 })
    clock.advance(1) // midnight
    expect(budgets.used('k')).toBe(0)
    expect(budgets.take('k', 10).allowed).toBe(true)
  })

  it('keeps one budget per key', () => {
    const budgets = new DailyBudgets(1, fakeClock().now)
    expect(budgets.take('a', 1).allowed).toBe(true)
    expect(budgets.take('a', 1).allowed).toBe(false)
    expect(budgets.take('b', 1).allowed).toBe(true)
  })

  it('prunes only earlier-day counters once the tracking bound is reached', () => {
    const clock = fakeClock()
    const budgets = new DailyBudgets(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS - 1; i += 1) budgets.take(`old-${i}`, 1)
    clock.advance(DAY_MS)
    budgets.take('today', 1)
    expect(budgets.size).toBe(MAX_TRACKED_BUCKETS)
    budgets.take('newcomer', 1)
    expect(budgets.size).toBe(2)
    expect(budgets.take('today', 1).allowed).toBe(false)
  })

  it('scans the map at most once per UTC day once the bound is reached, since same-day counters never become prunable', () => {
    const clock = fakeClock()
    const budgets = new DailyBudgets(1, clock.now)
    for (let i = 0; i < MAX_TRACKED_BUCKETS; i += 1) budgets.take(`today-${i}`, 1)
    // Observe the full-map scan itself: prune is private, so spy on the prototype.
    const prune = vi.spyOn(DailyBudgets.prototype as unknown as { prune: (today: number) => void }, 'prune')
    try {
      for (let i = 0; i < 5; i += 1) expect(budgets.take(`late-${i}`, 1).allowed).toBe(true)
      expect(prune).toHaveBeenCalledTimes(1)
      expect(budgets.size).toBe(MAX_TRACKED_BUCKETS + 5)
      clock.advance(DAY_MS)
      budgets.take('tomorrow', 1)
      expect(prune).toHaveBeenCalledTimes(2)
      expect(budgets.size).toBe(1)
    } finally {
      prune.mockRestore()
    }
  })
})
