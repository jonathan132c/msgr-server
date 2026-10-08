import { describe, expect, it } from 'vitest'
import { openDestination, sealDestination } from './destination-seal.js'

const ID = '7c3f2a0e-1b2c-4d5e-8f90-123456789abc'
const OTHER_ID = '00000000-0000-4000-8000-000000000000'

describe('sealDestination / openDestination', () => {
  it('round-trips and never stores the number in the clear', () => {
    const sealed = sealDestination('+15550100000', ID, 'seal-secret')
    expect(sealed.toString('utf8')).not.toContain('5550100000')
    expect(sealed.toString('hex')).not.toContain('5550100000')
    expect(openDestination(sealed, ID, 'seal-secret')).toBe('+15550100000')
  })

  it('uses a fresh nonce each time', () => {
    expect(sealDestination('+15550100000', ID, 'seal-secret').equals(sealDestination('+15550100000', ID, 'seal-secret'))).toBe(false)
  })

  it('refuses a value moved onto another session', () => {
    expect(() => openDestination(sealDestination('+15550100000', ID, 'seal-secret'), OTHER_ID, 'seal-secret')).toThrow()
  })

  it('refuses a different secret and a tampered byte', () => {
    const sealed = sealDestination('+15550100000', ID, 'seal-secret')
    expect(() => openDestination(sealed, ID, 'other-secret')).toThrow()
    const tampered = Buffer.from(sealed)
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 1
    expect(() => openDestination(tampered, ID, 'seal-secret')).toThrow()
  })

  it('refuses an empty secret', () => {
    expect(() => sealDestination('+15550100000', ID, '')).toThrow(/secret must not be empty/)
  })
})
