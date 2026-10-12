import { MAX_TRACKED_BUCKETS } from './rate-limit.js'
import type { TakeResult } from './rate-limit.js'

/** The default window SlidingWindowLimiter counts requests over, in milliseconds (a constructor argument overrides it). */
export const SLIDING_WINDOW_MS = 60_000

/** Construction options for SlidingWindowLimiter. */
export interface SlidingWindowOptions {
  /**
   * When every tracked key is live and a new key arrives at MAX_TRACKED_BUCKETS, evict the
   * least-recently admitted live key (true, the default) or let the map grow past the cap
   * (false). Pass false for limiters keyed per AUTHENTICATED account, where dropping a live
   * window would loosen a per-account cap under load (MSGR-11.2-SERVER review).
   */
  readonly evictLiveKeys?: boolean
}

/** One tracked key: its admitted timestamps, linked into newest-admitted-hit order. */
interface Entry {
  readonly key: string
  readonly times: number[]
  prev: Entry | undefined
  next: Entry | undefined
}

/**
 * At most `limit` requests per key in ANY rolling `windowMs` (default
 * SLIDING_WINDOW_MS), in process memory. WHY not TokenBuckets: a token bucket refills continuously,
 * so at 2/min the third request is admitted 30 seconds after the first two;
 * MSGR-2.3-SERVER's "a third discovery request within a minute is 429" needs
 * an exact window. Each key keeps only its last `limit` timestamps, so memory
 * is O(keys x limit) — meant for small limits like discovery's 2/min, and
 * still fine at MSGR-5.1-SERVER's 100 attachment uploads per hour. A long
 * window keeps most keys live, so making room past the cap frees little; that
 * is why it stops at the first live key rather than scanning the map (see
 * below), and a new key costs O(1) amortized however many keys are live
 * (MSGR-11.6-SERVER, answering the MSGR-5.1-SERVER review). The
 * clock is injectable so tests drive time instead of sleeping. Per-process
 * state: it resets on restart and is not shared across instances (the same
 * caveat as TokenBuckets).
 *
 * Tracked keys are HARD-capped at MAX_TRACKED_BUCKETS by default (MSGR-11.2-SERVER). WHY
 * hard, not "prune stale keys and grow if none are": the username-link resolve
 * route keys an UNAUTHENTICATED caller by IP, and an IPv6 holder can rotate
 * addresses faster than they age out, so a soft bound let the map grow without
 * limit and made every new address pay a full O(n) rescan. Keys sit in a doubly
 * linked list in order of each key's newest ADMITTED hit (an admit moves the key
 * to the tail; a refusal does not move it, matching "refused requests do not extend
 * the window"), so stale keys always sit at the head: making room unlinks them
 * from the head and stops at the first live key, O(1) amortized. WHY a linked list
 * and not the Map's own insertion order: V8 leaves a deleted Map entry in place
 * until the next rehash, so iterating from the front of a Map that is constantly
 * deleted from there steps over every tombstone — that made each eviction
 * O(deletes since rehash), about 100x the pre-cap cost. If the map is still full,
 * the least-recently admitted live key loses its window (unless
 * `evictLiveKeys: false`, which lets the map grow instead). That gives a rotator
 * nothing: forcing one eviction already costs MAX_TRACKED_BUCKETS fresh addresses,
 * each with its own full budget anyway. With eviction on, the exact window is
 * therefore exact only below the cap.
 */
export class SlidingWindowLimiter {
  private readonly entries = new Map<string, Entry>()
  /** Least-recently admitted key (the eviction end). */
  private head: Entry | undefined
  /** Most-recently admitted key. */
  private tail: Entry | undefined
  private readonly evictLiveKeys: boolean

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
    private readonly windowMs: number = SLIDING_WINDOW_MS,
    options: SlidingWindowOptions = {},
  ) {
    this.evictLiveKeys = options.evictLiveKeys ?? true
  }

  /** Record one request for key, or say how many whole seconds until the oldest in the window ages out. */
  take(key: string): TakeResult {
    const now = this.now()
    let entry = this.entries.get(key)
    if (entry === undefined) {
      if (this.entries.size >= MAX_TRACKED_BUCKETS) this.makeRoom(now)
      entry = { key, times: [], prev: undefined, next: undefined }
      this.entries.set(key, entry)
      this.append(entry)
    }
    const times = entry.times
    while (times.length > 0 && (times[0] ?? 0) <= now - this.windowMs) times.shift()
    if (times.length < this.limit) {
      times.push(now)
      // Move to the tail so list order stays newest-admitted-hit order (see makeRoom).
      if (entry !== this.tail) {
        this.unlink(entry)
        this.append(entry)
      }
      return { allowed: true }
    }
    const oldest = times[0] ?? now
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) }
  }

  /** How many keys are tracked (for tests of the pruning bound). */
  get size(): number {
    return this.entries.size
  }

  // A key whose every request has aged out of the window carries no state worth keeping.
  // List order is newest-admitted-hit order, so stale keys form a prefix: unlink it and stop
  // at the first live key. If Date.now ever steps backward the sweep may stop early and
  // leave some stale keys behind — conservative, and the hard cap below still bounds memory.
  private makeRoom(now: number): void {
    while (this.head !== undefined) {
      const times = this.head.times
      if ((times[times.length - 1] ?? 0) > now - this.windowMs) break
      this.remove(this.head)
    }
    if (!this.evictLiveKeys || this.entries.size < MAX_TRACKED_BUCKETS) return
    // Every tracked key is live: drop the least-recently admitted one (MSGR-11.2-SERVER).
    if (this.head !== undefined) this.remove(this.head)
  }

  private remove(entry: Entry): void {
    this.unlink(entry)
    this.entries.delete(entry.key)
  }

  private append(entry: Entry): void {
    entry.prev = this.tail
    entry.next = undefined
    if (this.tail === undefined) this.head = entry
    else this.tail.next = entry
    this.tail = entry
  }

  private unlink(entry: Entry): void {
    if (entry.prev === undefined) this.head = entry.next
    else entry.prev.next = entry.next
    if (entry.next === undefined) this.tail = entry.prev
    else entry.next.prev = entry.prev
    entry.prev = undefined
    entry.next = undefined
  }
}
