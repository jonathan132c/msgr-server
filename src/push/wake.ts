import type { FastifyBaseLogger } from 'fastify'
import type { MailboxNotifier, WakeKind } from '../messages/notifier.js'
import type { PushMetrics } from './metrics.js'
import { PushSendError } from './push-sender.js'
import type { PushSenders } from './push-sender.js'
import type { PushChannel, PushToken, PushTokenLookup } from './token-store.js'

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
 *
 * A call offer (MSGR-8.1-SERVER, kind 'call-offer') is debounced on its own
 * key, so an ordinary wake moments earlier never swallows it. It goes to the
 * device's apns-voip (PushKit) token when there is one; if Apple says that
 * token is dead it is dropped and the offer falls back to the regular token,
 * which is also where it goes when the device has no VoIP token (an FCM
 * device's regular wake is already high-priority and data-only). An ordinary
 * wake never touches the VoIP token: a VoIP push that does not ring a call
 * gets an iOS app killed.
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
    this.unsubscribe = this.deps.notifier.subscribeAll((aci, deviceId, kind) => this.onMail(aci, deviceId, kind))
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

  private onMail(aci: string, deviceId: number, kind: WakeKind): void {
    if (this.deps.connections.has(aci, deviceId)) return
    const now = this.now()
    const key = `${aci.toLowerCase()}.${deviceId}${kind === 'call-offer' ? '#offer' : ''}`
    const last = this.lastWake.get(key)
    if (last !== undefined && now - last < this.debounceMs) return
    this.lastWake.set(key, now)
    if (this.lastWake.size > WAKE_DEBOUNCE_SWEEP_AT) this.sweep(now)
    const wake = this.wake(aci, deviceId, kind).finally(() => this.inFlight.delete(wake))
    this.inFlight.add(wake)
  }

  private sweep(now: number): void {
    for (const [key, at] of this.lastWake) {
      if (now - at >= this.debounceMs) this.lastWake.delete(key)
    }
  }

  // Never rejects: it runs detached from the request that stored the mail,
  // and the token is never put in a log line (only the device address).
  private async wake(aci: string, deviceId: number, kind: WakeKind): Promise<void> {
    if (kind === 'call-offer') {
      const voip = await this.lookup(aci, deviceId, 'voip')
      if (voip === null) return
      // A dead VoIP token was just dropped: the regular token still reaches the device.
      if (voip !== undefined && (await this.deliver(aci, deviceId, voip)) !== 'dropped') return
    }
    const token = await this.lookup(aci, deviceId, 'regular')
    if (token === null || token === undefined) return
    await this.deliver(aci, deviceId, token)
  }

  // undefined: no token in that slot; null: the lookup failed (already logged).
  private async lookup(aci: string, deviceId: number, channel: PushChannel): Promise<PushToken | undefined | null> {
    try {
      return await this.deps.tokens.get(aci, deviceId, channel)
    } catch (err) {
      this.deps.logger.error({ err, aci, deviceId }, 'push token lookup failed')
      return null
    }
  }

  // One provider send, routed by the token's platform. 'dropped' means the
  // provider said the token is dead and its row is gone.
  private async deliver(aci: string, deviceId: number, token: PushToken): Promise<'sent' | 'failed' | 'dropped'> {
    const { tokens, senders, metrics, logger } = this.deps
    const { platform } = token
    metrics.attempts.inc()
    try {
      await senders[platform].send(token.token)
      return 'sent'
    } catch (err) {
      metrics.failures.inc()
      if (!(err instanceof PushSendError)) {
        // An unexpected error may carry anything in its message; log its name only.
        logger.warn({ aci, deviceId, platform, error: err instanceof Error ? err.name : 'unknown' }, WAKE_FAILED_MESSAGE)
        return 'failed'
      }
      if (!err.unregistered) {
        logger.warn({ aci, deviceId, platform, status: err.status, reason: err.reason }, WAKE_FAILED_MESSAGE)
        return 'failed'
      }
      try {
        await tokens.delete(aci, deviceId, token.token)
      } catch (deleteErr) {
        logger.error({ err: deleteErr, aci, deviceId }, 'push token delete failed')
        return 'failed'
      }
      logger.warn({ aci, deviceId, platform, status: err.status, reason: err.reason }, TOKEN_DROPPED_MESSAGE)
      return 'dropped'
    }
  }
}
