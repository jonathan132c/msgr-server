import { describe, expect, it } from 'vitest'
import { CODE_DIGITS, hashCode, mintCode, verifyCode } from './code-hash.js'

// Small memory cost keeps the suite fast; the parameter is still honoured (m= in the PHC string).
const MEMORY_KIB = 1024

describe('mintCode', () => {
  it('always returns exactly six decimal digits', () => {
    for (let i = 0; i < 500; i += 1) expect(mintCode()).toMatch(/^\d{6}$/)
    expect(CODE_DIGITS).toBe(6)
  })

  it('is not a constant', () => {
    const seen = new Set(Array.from({ length: 50 }, () => mintCode()))
    expect(seen.size).toBeGreaterThan(1)
  })
})

describe('hashCode / verifyCode', () => {
  it('produces an Argon2id PHC string at the configured memory cost, never the raw code', async () => {
    const stored = await hashCode('123456', MEMORY_KIB)
    expect(stored.startsWith('$argon2id$')).toBe(true)
    expect(stored).toContain(`m=${MEMORY_KIB}`)
    expect(stored).not.toContain('123456')
  })

  it('salts: the same code hashes differently each time', async () => {
    expect(await hashCode('123456', MEMORY_KIB)).not.toBe(await hashCode('123456', MEMORY_KIB))
  })

  it('verifies the right code and rejects a wrong one', async () => {
    const stored = await hashCode('024680', MEMORY_KIB)
    expect(await verifyCode('024680', stored)).toBe(true)
    expect(await verifyCode('024681', stored)).toBe(false)
  })

  it('treats a malformed stored hash as a mismatch', async () => {
    expect(await verifyCode('123456', 'not-a-hash')).toBe(false)
  })
})
