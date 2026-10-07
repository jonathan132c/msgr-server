import { describe, expect, it } from 'vitest'
import { NUMBER_HASH_BYTES, numberHash } from './number-hash.js'

describe('numberHash', () => {
  it('is HMAC-SHA256 (RFC 4231 test case 2)', () => {
    expect(numberHash('what do ya want for nothing?', 'Jefe').toString('hex')).toBe(
      '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843',
    )
  })

  it('returns a stable 32-byte digest for the same number and pepper', () => {
    const hash = numberHash('+15555550100', 'test-pepper')
    expect(hash).toHaveLength(NUMBER_HASH_BYTES)
    expect(hash.toString('hex')).toBe('c282d2dab48ffa3d403a3dbc88473db673fd3f92a8fc7a1fc46d71c5bf31f695')
    expect(numberHash('+15555550100', 'test-pepper').equals(hash)).toBe(true)
  })

  it('changes when the pepper changes', () => {
    expect(numberHash('+15555550100', 'other-pepper').equals(numberHash('+15555550100', 'test-pepper'))).toBe(false)
  })

  it('changes when the number changes', () => {
    expect(numberHash('+15555550101', 'test-pepper').equals(numberHash('+15555550100', 'test-pepper'))).toBe(false)
  })

  it('never contains the raw number', () => {
    const hash = numberHash('+15555550100', 'test-pepper')
    expect(hash.toString('utf8')).not.toContain('15555550100')
    expect(hash.toString('hex')).not.toContain('15555550100')
  })

  it('refuses an empty pepper rather than producing an unkeyed hash', () => {
    expect(() => numberHash('+15555550100', '')).toThrow(/pepper/)
  })
})
