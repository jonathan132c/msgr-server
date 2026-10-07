import type { FastifyBaseLogger } from 'fastify'
import type { MailboxNotifier } from '../messages/notifier.js'
import type { PushMetrics } from './metrics.js'
import { PushSendError } from './push-sender.js'
import type { PushSenders } from './push-sender.js'
import type { PushTokenLookup } from './token-store.js'

/** At most one wake per device per this many ms (ticket MSGR-1.8: "at most one per device per 10 s"). */
export const WAKE_DEBOUNCE_MS = 10_000

/** Debounce entries kept before expired ones are swept; bounds memory without a timer. */
export const WAKE_DEBOUNCE_SWEEP_AT = 10_000

/** The warn line written when a provider says a token is dead and its row is dropped. */
export const TOKEN_DROPPED_MESSAGE = 'push token unregistered by the provider; dropped'

/** The warn line written when a wake fails for any other reason. */
export const WAKE_FAILED_MESSAGE = 'push wake failed'

/** What PushWaker needs from the composition root. */
export interface PushWakerDeps {
  readonly notifier: MailboxNotifier
  /** Whether the device has a live delivery socket (ConnectionRegistry). */
  readonly connections: { has(aci: string, deviceId: number): boolean }
  readonly tokens: PushTokenLookup
  readonly senders: PushSenders
  readonly metrics: PushMetrics
  readonly logger: FastifyBaseLogger
  /** Milliseconds clock for the debounce; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
  /** WAKE_DEBOUNCE_MS when absent. */
  readonly debounceMs?: number
}

/**
 * Turns "new mail for (aci, deviceId)" into at most one content-free wake.
 *
 * A device with a live WebSocket is skipped: MSGR-1.7 delivery is already
 * draining its mailbox. Otherwise the first notification in a debounce window
 * looks up the device's token and wakes it; the rest of a burst is dropped,
 * since one wake makes the app fetch everything pending. The debounce is
 * process-local, which is enough: it limits provider traffic, not
 * correctness — a missed wake is covered by the next one or the app's own
 * fetch on open.
 */
export class PushWaker {
  private readonly lastWake = new Map<string, number>()
  private readonly inFlight = new Set<Promise<void>>()
  private readonly now: () => number
  private readonly debounceMs: number
  private unsubscribe: (() => void) | undefined

  constructor(private readonly deps: PushWakerDeps) {
    this.now = deps.now ?? Date.now
    this.debounceMs = deps.debounceMs ?? WAKE_DEBOUNCE_MS
  }

  /** Subscribe to the mailbox; idempotent. */
  start(): void {
    if (this.unsubscribe !== undefined) return
    this.unsubscribe = this.deps.notifier.subscribeAll((aci, deviceId) => this.onMail(aci, deviceId))
  }

  /** Stop waking; in-flight wakes finish (await idle() to wait for them). */
  stop(): void {
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  /** Resolves once every wake started so far has settled (shutdown and tests). */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight])
  }

  private onMail(aci: string, deviceId: number): void {
    if (this.deps.connections.has(aci, deviceId)) return
    const now = this.now()
    const key = `${aci.toLowerCase()}.${deviceId}`
    const last = this.lastWake.get(key)
    if (last !== undefined && now - last < this.debounceMs) return
    this.lastWake.set(key, now)
    if (this.lastWake.size > WAKE_DEBOUNCE_SWEEP_AT) this.sweep(now)
    const wake = this.wake(aci, deviceId).finally(() => this.inFlight.delete(wake))
    this.inFlight.add(wake)
  }

  private sweep(now: number): void {
    for (const [key, at] of this.lastWake) {
      if (now - at >= this.debounceMs) this.lastWake.delete(key)
    }
  }

  // Never rejects: it runs detached from the request that stored the mail,
  // and the token is never put in a log line (only the device address).
  private async wake(aci: string, deviceId: number): Promise<void> {
    const { tokens, senders, metrics, logger } = this.deps
    let token
    try {
      token = await tokens.get(aci, deviceId)
    } catch (err) {
      logger.error({ err, aci, deviceId }, 'push token lookup failed')
      return
    }
    if (token === undefined) return
    const { platform } = token
    metrics.attempts.inc()
    try {
      await senders[platform].send(token.token)
    } catch (err) {
      metrics.failures.inc()
      if (!(err instanceof PushSendError)) {
        // An unexpected error may carry anything in its message; log its name only.
        logger.warn({ aci, deviceId, platform, error: err instanceof Error ? err.name : 'unknown' }, WAKE_FAILED_MESSAGE)
        return
      }
      if (!err.unregistered) {
        logger.warn({ aci, deviceId, platform, status: err.status, reason: err.reason }, WAKE_FAILED_MESSAGE)
        return
      }
      try {
        await tokens.delete(aci, deviceId, token.token)
      } catch (deleteErr) {
        logger.error({ err: deleteErr, aci, deviceId }, 'push token delete failed')
        return
      }
      logger.warn({ aci, deviceId, platform, status: err.status, reason: err.reason }, TOKEN_DROPPED_MESSAGE)
    }
  }
}
