import { MAX_TRACKED_BUCKETS } from './rate-limit.js'
import type { TakeResult } from './rate-limit.js'

/** One UTC day in milliseconds: the DailyBudgets window. */
export const DAY_MS = 86_400_000

interface Spend {
  day: number
  used: number
}

/**
 * A weighted per-key budget that resets at 00:00 UTC, in process memory —
 * MSGR-2.3-SERVER's "20,000 hashes/day per account", where one request
 * spends as many units as hashes it carries. A request that would overrun
 * the budget is refused WHOLE and spends nothing, so a client can retry a
 * smaller batch. A fixed UTC day (not a rolling 24 h) keeps one counter per
 * key. The clock is injectable so tests drive time instead of sleeping.
 * Per-process state: it resets on restart and is not shared across instances
 * (the same caveat as TokenBuckets).
 */
export class DailyBudgets {
  private readonly spent = new Map<string, Spend>()
  /** The UTC day of the last prune; NaN until the first one. */
  private prunedDay = Number.NaN

  constructor(
    private readonly perDay: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Spend `units` of key's budget for today, or say how many whole seconds until the next UTC midnight. */
  take(key: string, units: number): TakeResult {
    const now = this.now()
    const day = Math.floor(now / DAY_MS)
    let spend = this.spent.get(key)
    if (spend === undefined) {
      if (this.spent.size >= MAX_TRACKED_BUCKETS && this.prunedDay !== day) this.prune(day)
      spend = { day, used: 0 }
      this.spent.set(key, spend)
    } else if (spend.day !== day) {
      spend.day = day
      spend.used = 0
    }
    if (spend.used + units <= this.perDay) {
      spend.used += units
      return { allowed: true }
    }
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(((day + 1) * DAY_MS - now) / 1000)) }
  }

  /** Units key has spent today (0 when untracked or on an earlier day). */
  used(key: string): number {
    const spend = this.spent.get(key)
    return spend === undefined || spend.day !== Math.floor(this.now() / DAY_MS) ? 0 : spend.used
  }

  /** How many keys are tracked (for tests of the pruning bound). */
  get size(): number {
    return this.spent.size
  }

  // A counter from an earlier day is already reset in effect. After one prune
  // every remaining counter is stamped today and cannot become prunable until
  // the next UTC midnight, so scanning again the same day would free nothing:
  // prune at most once per day (the bound is soft within a day, as TokenBuckets'
  // is within a minute).
  private prune(today: number): void {
    this.prunedDay = today
    for (const [key, spend] of this.spent) {
      if (spend.day !== today) this.spent.delete(key)
    }
  }
}
