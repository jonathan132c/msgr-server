import type { Counter, MetricsRegistry } from '../metrics/registry.js'

/**
 * The push counters GET /metrics serves (MSGR-1.8): every wake handed to a
 * provider sender, and every one that failed (provider refusal, transport
 * error, unregistered token, or no sender configured for the platform).
 * Label-free, like every counter on the registry: no aci or token rides along.
 */
export class PushMetrics {
  readonly attempts: Counter
  readonly failures: Counter

  constructor(registry: MetricsRegistry) {
    this.attempts = registry.counter('msgr_push_attempts_total', 'Push wakes handed to a provider sender.')
    this.failures = registry.counter('msgr_push_failures_total', 'Push wakes that failed (refused, unreachable, unregistered or unconfigured).')
  }
}
