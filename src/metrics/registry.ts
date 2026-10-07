// Process-local operational counters served by GET /metrics (ticket MSGR-1.7).
// Dependency-free Prometheus text exposition: counters only, never a label
// that could carry an aci, guid or anything else about a message.

/** Prometheus metric names: [a-zA-Z_:][a-zA-Z0-9_:]* (exposition format). */
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/

/** Content type of the Prometheus text exposition format, version 0.0.4. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8'

/** A monotonically increasing counter. */
export interface Counter {
  /** Add n (default 1); a negative or non-integer n is a bug and throws. */
  inc(n?: number): void
  /** The current value. */
  readonly value: number
}

class CounterImpl implements Counter {
  private current = 0

  constructor(readonly name: string, readonly help: string) {}

  inc(n = 1): void {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`counter ${this.name} can only grow by a non-negative integer`)
    this.current += n
  }

  get value(): number {
    return this.current
  }
}

/**
 * The counters one process exposes. Later tickets (MSGR-1.8 push attempts and
 * failures) register theirs on the same instance buildApp holds, so one
 * /metrics answer covers them all.
 */
export class MetricsRegistry {
  private readonly counters = new Map<string, CounterImpl>()

  /** Register (or return the already-registered) counter called name. */
  counter(name: string, help: string): Counter {
    if (!METRIC_NAME.test(name)) throw new Error(`invalid metric name ${name}`)
    let counter = this.counters.get(name)
    if (counter === undefined) {
      counter = new CounterImpl(name, help)
      this.counters.set(name, counter)
    }
    return counter
  }

  /** Every counter in Prometheus text format, sorted by name. */
  render(): string {
    const lines: string[] = []
    for (const counter of [...this.counters.values()].sort((a, b) => a.name.localeCompare(b.name))) {
      lines.push(`# HELP ${counter.name} ${counter.help}`, `# TYPE ${counter.name} counter`, `${counter.name} ${counter.value}`)
    }
    return lines.length === 0 ? '' : `${lines.join('\n')}\n`
  }
}

/** Most pushed-but-unacked guids remembered for the re-delivery count; the oldest are forgotten first. */
export const MAX_REMEMBERED_PUSHES = 100_000

/**
 * The three delivery counters the ticket names: envelopes pushed over a
 * WebSocket, envelopes acked (WebSocket ack or DELETE /v1/messages/:guid), and
 * envelopes re-delivered (pushed again after an earlier push nobody acked).
 *
 * WHY re-delivery is counted from memory: the mailbox has no delivered_at
 * column, so re-delivery is stateless (an unacked row is simply still there on
 * the next connect). The set of pushed guids is process-local and bounded, so
 * the count undercounts across restarts and past MAX_REMEMBERED_PUSHES — it is
 * an operational signal, not an exact ledger.
 */
export class DeliveryMetrics {
  readonly pushed: Counter
  readonly acked: Counter
  readonly redelivered: Counter
  // Map for its insertion order: the first key is the oldest push.
  private readonly pushedGuids = new Map<string, true>()

  constructor(registry: MetricsRegistry, private readonly maxRemembered = MAX_REMEMBERED_PUSHES) {
    this.pushed = registry.counter('msgr_envelopes_pushed_total', 'Envelopes pushed to a device over a WebSocket.')
    this.acked = registry.counter('msgr_envelopes_acked_total', 'Envelopes a device acknowledged (WebSocket ack or DELETE).')
    this.redelivered = registry.counter('msgr_envelopes_redelivered_total', 'Envelopes pushed again after an unacknowledged push.')
  }

  /** One envelope went out on a socket; a guid already pushed and never acked counts as re-delivered. */
  recordPush(guid: string): void {
    this.pushed.inc()
    if (this.pushedGuids.has(guid)) {
      this.redelivered.inc()
      this.pushedGuids.delete(guid)
    } else if (this.pushedGuids.size >= this.maxRemembered) {
      const oldest = this.pushedGuids.keys().next()
      if (oldest.done !== true) this.pushedGuids.delete(oldest.value)
    }
    this.pushedGuids.set(guid, true)
  }

  /** One envelope was acknowledged and deleted. */
  recordAck(guid: string): void {
    this.acked.inc()
    this.pushedGuids.delete(guid)
  }
}
