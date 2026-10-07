import { describe, expect, it } from 'vitest'
import { DeliveryMetrics, MetricsRegistry } from './registry.js'

describe('MetricsRegistry', () => {
  it('renders every counter in Prometheus text, sorted by name', () => {
    const registry = new MetricsRegistry()
    registry.counter('b_total', 'B things.').inc(2)
    registry.counter('a_total', 'A things.')
    expect(registry.render()).toBe(
      '# HELP a_total A things.\n# TYPE a_total counter\na_total 0\n'
      + '# HELP b_total B things.\n# TYPE b_total counter\nb_total 2\n',
    )
  })

  it('hands back the same counter for the same name', () => {
    const registry = new MetricsRegistry()
    registry.counter('x_total', 'x').inc()
    registry.counter('x_total', 'x').inc()
    expect(registry.counter('x_total', 'x').value).toBe(2)
  })

  it('refuses an invalid name and a negative or fractional increment', () => {
    const registry = new MetricsRegistry()
    expect(() => registry.counter('bad-name', 'x')).toThrow()
    const counter = registry.counter('ok_total', 'x')
    expect(() => counter.inc(-1)).toThrow()
    expect(() => counter.inc(0.5)).toThrow()
  })
})

describe('DeliveryMetrics', () => {
  const a = '00000000-0000-4000-8000-00000000000a'
  const b = '00000000-0000-4000-8000-00000000000b'

  it('counts a second push of an unacked guid as re-delivered', () => {
    const metrics = new DeliveryMetrics(new MetricsRegistry())
    metrics.recordPush(a)
    metrics.recordPush(b)
    metrics.recordPush(a)
    expect([metrics.pushed.value, metrics.redelivered.value]).toEqual([3, 1])
  })

  it('does not count a push after an ack as re-delivered', () => {
    const metrics = new DeliveryMetrics(new MetricsRegistry())
    metrics.recordPush(a)
    metrics.recordAck(a)
    metrics.recordPush(a)
    expect([metrics.pushed.value, metrics.acked.value, metrics.redelivered.value]).toEqual([2, 1, 0])
  })

  it('remembers at most maxRemembered pushes, forgetting the oldest first', () => {
    const metrics = new DeliveryMetrics(new MetricsRegistry(), 1)
    metrics.recordPush(a)
    metrics.recordPush(b)
    metrics.recordPush(a)
    expect(metrics.redelivered.value).toBe(0)
    metrics.recordPush(a)
    expect(metrics.redelivered.value).toBe(1)
  })
})
