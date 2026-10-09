import { MAX_TRACKED_BUCKETS } from './rate-limit.js'
import type { TakeResult } from './rate-limit.js'

/** The default window SlidingWindowLimiter counts requests over, in milliseconds (a constructor argument overrides it). */
export const SLIDING_WINDOW_MS = 60_000

/**
 * At most `limit` requests per key in ANY rolling `windowMs` (default
 * SLIDING_WINDOW_MS), in process memory. WHY not TokenBuckets: a token bucket refills continuously,
 * so at 2/min the third request is admitted 30 seconds after the first two;
 * MSGR-2.3-SERVER's "a third discovery request within a minute is 429" needs
 * an exact window. Each key keeps only its last `limit` timestamps, so memory
 * is O(keys x limit) — meant for small limits like discovery's 2/min, and
 * still fine at MSGR-5.1-SERVER's 100 attachment uploads per hour. The
 * clock is injectable so tests drive time instead of sleeping. Per-process
 * state: it resets on restart and is not shared across instances (the same
 * caveat as TokenBuckets).
 *
 * Tracked keys are HARD-capped at MAX_TRACKED_BUCKETS (MSGR-11.2-SERVER). WHY
 * hard, not "prune stale keys and grow if none are": the username-link resolve
 * route keys an UNAUTHENTICATED caller by IP, and an IPv6 holder can rotate
 * addresses faster than they age out, so a soft bound let the map grow without
 * limit and made every new address pay a full O(n) rescan. The Map is kept in
 * order of each key's newest ADMITTED hit (an admit re-inserts the key at the
 * back; a refusal does not move it, matching "refused requests do not extend
 * the window"), so stale keys always sit at the front: making room sweeps them
 * from the front and stops at the first live key, O(1) amortized. If the map is
 * still full, the least-recently admitted live key loses its window. That gives
 * a rotator nothing: forcing one eviction already costs MAX_TRACKED_BUCKETS
 * fresh addresses, each with its own full budget anyway. The exact window is
 * therefore exact only below the cap.
 */
export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>()

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
    private readonly windowMs: number = SLIDING_WINDOW_MS,
  ) {}

  /** Record one request for key, or say how many whole seconds until the oldest in the window ages out. */
  take(key: string): TakeResult {
    const now = this.now()
    let times = this.hits.get(key)
    if (times === undefined) {
      if (this.hits.size >= MAX_TRACKED_BUCKETS) this.makeRoom(now)
      times = []
      this.hits.set(key, times)
    }
    while (times.length > 0 && (times[0] ?? 0) <= now - this.windowMs) times.shift()
    if (times.length < this.limit) {
      times.push(now)
      // Re-insert at the back so Map order stays newest-admitted-hit order (see makeRoom).
      this.hits.delete(key)
      this.hits.set(key, times)
      return { allowed: true }
    }
    const oldest = times[0] ?? now
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) }
  }

  /** How many keys are tracked (for tests of the pruning bound). */
  get size(): number {
    return this.hits.size
  }

  // A key whose every request has aged out of the window carries no state worth keeping.
  // Map order is newest-admitted-hit order, so stale keys form a prefix: sweep it and stop
  // at the first live key. If Date.now ever steps backward the sweep may stop early and
  // leave some stale keys behind — conservative, and the hard cap below still bounds memory.
  private makeRoom(now: number): void {
    for (const [key, times] of this.hits) {
      if ((times[times.length - 1] ?? 0) > now - this.windowMs) break
      this.hits.delete(key)
    }
    if (this.hits.size < MAX_TRACKED_BUCKETS) return
    // Every tracked key is live: drop the least-recently admitted one (MSGR-11.2-SERVER).
    const oldest = this.hits.keys().next().value
    if (oldest !== undefined) this.hits.delete(oldest)
  }
}
