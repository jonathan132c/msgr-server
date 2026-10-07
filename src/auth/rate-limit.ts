import type { FastifyReply, FastifyRequest } from 'fastify'
import { clientIp, sendRateLimited } from '../server/http.js'

/** The window RATE_LIMIT_PER_MIN is measured over: a drained bucket refills fully in this many seconds. */
export const RATE_LIMIT_WINDOW_SECONDS = 60
/** Buckets tracked per limiter before idle (fully refilled) ones are pruned, bounding memory under key churn. */
export const MAX_TRACKED_BUCKETS = 100_000

/** A take() outcome; retryAfter is whole seconds until one token is back (at least 1). */
export type TakeResult = { readonly allowed: true } | { readonly allowed: false, readonly retryAfter: number }

interface Bucket {
  tokens: number
  at: number
}

/**
 * Token buckets keyed by string, in process memory: capacity tokens per key,
 * refilled continuously at capacity per RATE_LIMIT_WINDOW_SECONDS, refilled
 * lazily on access. The clock is injectable so tests drive time instead of
 * sleeping. Per-process state: it resets on restart and is not shared across
 * instances — acceptable for one relay process; a shared store can replace
 * this class behind the same take() without touching the hooks.
 */
export class TokenBuckets {
  private readonly buckets = new Map<string, Bucket>()
  private readonly perMs: number

  constructor(
    private readonly capacity: number,
    private readonly now: () => number = Date.now,
  ) {
    this.perMs = capacity / (RATE_LIMIT_WINDOW_SECONDS * 1000)
  }

  /** Spend one token for key, or say how long until one is back. */
  take(key: string): TakeResult {
    const now = this.now()
    let bucket = this.buckets.get(key)
    if (bucket === undefined) {
      if (this.buckets.size >= MAX_TRACKED_BUCKETS) this.prune(now)
      bucket = { tokens: this.capacity, at: now }
      this.buckets.set(key, bucket)
    } else {
      bucket.tokens = Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.at) * this.perMs)
      bucket.at = now
    }
    if (bucket.tokens >= 1) {
      bucket.tokens -= 1
      return { allowed: true }
    }
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / this.perMs / 1000)) }
  }

  /** How many keys are tracked (for tests of the pruning bound). */
  get size(): number {
    return this.buckets.size
  }

  // A bucket that would be full again carries no state worth keeping.
  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (bucket.tokens + Math.max(0, now - bucket.at) * this.perMs >= this.capacity) this.buckets.delete(key)
    }
  }
}

/** Options for installRateLimit. */
export interface RateLimitOptions {
  /** Bucket capacity and refill per minute: config.rateLimitPerMin (RATE_LIMIT_PER_MIN). */
  readonly perMin: number
  /** Milliseconds clock; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

/** The two hooks an authenticated scope installs; split because they must sit on either side of device auth. */
export interface RateLimitHooks {
  /** onRequest: per client IP, before validation and before any Argon2id work, so password guessing is throttled too. */
  readonly perIp: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>
  /** preHandler, AFTER device auth: per authenticated account (request.device.aci). */
  readonly perAccount: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>
}

/**
 * Build the per-IP and per-account token-bucket hooks. The IP is
 * clientIp(request), which honours TRUSTED_PROXY_HOPS — never a raw
 * client-written X-Forwarded-For entry. Refusals answer 429 with
 * retry-after in the header and retryAfter in the body.
 */
export function rateLimitHooks(options: RateLimitOptions): RateLimitHooks {
  const byIp = new TokenBuckets(options.perMin, options.now)
  const byAccount = new TokenBuckets(options.perMin, options.now)
  return {
    async perIp(request, reply) {
      const result = byIp.take(clientIp(request))
      return result.allowed ? undefined : sendRateLimited(request, reply, result.retryAfter)
    },
    async perAccount(request, reply) {
      // No device means the hook was installed ahead of device auth: fail closed
      // rather than silently degrade to per-IP only.
      if (request.device == null) throw new Error('per-account rate limit ran before device auth')
      const result = byAccount.take(request.device.aci)
      return result.allowed ? undefined : sendRateLimited(request, reply, result.retryAfter)
    },
  }
}

