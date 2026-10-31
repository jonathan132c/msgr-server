import type { FastifyBaseLogger } from 'fastify'
import type { MailboxNotifier, WakeKind } from '../messages/notifier.js'
import type { PushMetrics } from './metrics.js'
import { PushSendError } from './push-sender.js'
import type { PushSenders } from './push-sender.js'
import type { PushChannel, PushToken, PushTokenLookup } from './token-store.js'

/** At most one wake per device per this many ms (ticket MSGR-1.8: "at most one per device per 10 s"). */
export const WAKE_DEBOUNCE_MS = 10_000

/** Give a healthy socket two seconds to ACK before checking whether it actually delivered the mailbox. */
export const SOCKET_ACK_GRACE_MS = 2_000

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
  /** Durable mailbox state: a registered socket alone cannot prove receipt. */
  readonly pending: { hasPending(aci: string, deviceId: number, alertOnly?: boolean): Promise<boolean> }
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
 * A registered WebSocket gets a short ACK grace. If its mailbox remains
 * pending, a wake still goes out: a suspended app or half-open socket cannot
 * indefinitely suppress APNs/FCM. A socket that ACKed everything gets no push.
 * Otherwise the first notification in a debounce window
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
  private readonly deferred = new Map<string, { timer: ReturnType<typeof setTimeout>, dirty: boolean }>()
  private generation = 0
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
    this.generation += 1
    for (const entry of this.deferred.values()) {
      clearTimeout(entry.timer)
    }
    this.deferred.clear()
  }

  /** Joins running mailbox checks and provider sends. stop() cancels future timers before shutdown joins them. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all([...this.inFlight])
  }

  private onMail(aci: string, deviceId: number, kind: WakeKind): void {
    // A typing indicator (MSGR-5.16-SERVER) neither wakes an offline device nor arms the ACK-grace recheck: a woken
    // opted-in iPhone would show a generic "New message" alert while the sender is only typing.
    if (kind === 'none') return
    if (this.deps.connections.has(aci, deviceId)) {
      this.deferPending(aci, deviceId, SOCKET_ACK_GRACE_MS)
      return
    }
    this.dispatchWake(aci, deviceId, kind)
  }

  private dispatchWake(aci: string, deviceId: number, kind: WakeKind): void {
    const now = this.now()
    const key = `${aci.toLowerCase()}.${deviceId}${kind === 'call-offer' ? '#offer' : ''}`
    const last = this.lastWake.get(key)
    if (last !== undefined && now - last < this.debounceMs) {
      // The previous wake may already have drained before this mail arrived. Recheck at the trailing boundary.
      if (kind === 'ordinary') this.deferPending(aci, deviceId, this.debounceMs - (now - last))
      return
    }
    this.lastWake.set(key, now)
    if (this.lastWake.size > WAKE_DEBOUNCE_SWEEP_AT) this.sweep(now)
    const wake = this.wake(aci, deviceId, kind).finally(() => this.inFlight.delete(wake))
    this.inFlight.add(wake)
  }

  /** Deferred checks always use the ordinary channel: generic pending mail cannot establish a live call offer. */
  private deferPending(aci: string, deviceId: number, delayMs: number): void {
    const key = `${aci.toLowerCase()}.${deviceId}`
    const previous = this.deferred.get(key)
    if (previous !== undefined) {
      previous.dirty = true
      return
    }
    const generation = this.generation
    const timer = setTimeout(() => {
      const running = this.recheckPending(aci, deviceId, key, generation).finally(() => this.inFlight.delete(running))
      this.inFlight.add(running)
    }, delayMs)
    timer.unref()
    this.deferred.set(key, { timer, dirty: false })
  }

  private async recheckPending(aci: string, deviceId: number, key: string, generation: number): Promise<void> {
    const entry = this.deferred.get(key)
    if (entry === undefined) return
    // Retire synchronously at every final decision, before returning to the microtask queue. A new mail signal then
    // creates its own check; an old check can never delete a replacement installed after stop/restart.
    const retire = (): void => { if (this.deferred.get(key) === entry) this.deferred.delete(key) }
    try {
      do {
        entry.dirty = false
        const pending = await this.deps.pending.hasPending(aci, deviceId)
        if (generation !== this.generation) { retire(); return }
        if (pending) {
          retire()
          this.dispatchWake(aci, deviceId, 'ordinary')
          return
        }
        // A new mail signal during the database read must not be swallowed by an older empty result.
      } while (entry.dirty)
      retire()
    } catch {
      retire()
      // No token, content, address or provider error reaches this diagnostic.
      this.deps.logger.warn({ deviceId }, 'pending mailbox check failed before push wake')
      if (generation === this.generation) this.dispatchWake(aci, deviceId, 'ordinary')
    }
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
      const alert = platform === 'apns' && token.alertNotifications === true
        && await this.deps.pending.hasPending(aci, deviceId, true)
      await senders[platform].send(token.token, { alert })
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
