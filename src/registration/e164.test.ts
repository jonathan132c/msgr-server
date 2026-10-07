import { describe, expect, it } from 'vitest'
import { numberHash } from '../crypto/number-hash.js'
import { InvalidNumberError, normalizeE164 } from './e164.js'

describe('normalizeE164', () => {
  it('returns canonical E.164 unchanged', () => {
    expect(normalizeE164('+15550100000')).toBe('+15550100000')
  })

  it.each([
    '+1 (555) 010-0000',
    '+1 555 010 0000',
    '+1-555-010-0000',
    '+1.555.010.0000',
    '001 555 010 0000',
    ' +15550100000 ',
  ])('normalises %s to the same E.164 string', (spelling) => {
    expect(normalizeE164(spelling)).toBe('+15550100000')
  })

  it('maps two spellings of one number to one number_hash', () => {
    const pepper = 'test-pepper'
    const a = numberHash(normalizeE164('+1 (555) 010-0000'), pepper)
    const b = numberHash(normalizeE164('+15550100000'), pepper)
    expect(a.equals(b)).toBe(true)
  })

  it.each([
    '',
    '5550100000',
    '+0123456789',
    '+12345',
    '+1234567890123456',
    '+1555abc0000',
    '++15550100000',
  ])('rejects %j', (input) => {
    expect(() => normalizeE164(input)).toThrow(InvalidNumberError)
  })

  it('never echoes the rejected input in the error message', () => {
    try {
      normalizeE164('+1555abc0000')
    } catch (err) {
      expect((err as Error).message).not.toContain('1555')
      return
    }
    throw new Error('expected InvalidNumberError')
  })
})
