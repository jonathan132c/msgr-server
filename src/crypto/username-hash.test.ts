import { describe, expect, it } from 'vitest'
import { USERNAME_HASH_BYTES, canonicalUsername, usernameHash } from './username-hash.js'

describe('usernameHash', () => {
  it('is plain SHA-256 (FIPS 180-2 "abc" vector)', () => {
    expect(usernameHash('abc').toString('hex')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('returns a 32-byte digest a client can reproduce from the canonical username alone', () => {
    const hash = usernameHash('rowan.42')
    expect(hash).toHaveLength(USERNAME_HASH_BYTES)
    expect(hash.toString('hex')).toBe('d3e787bc27943e4fbb40b9a5360b1fc182c9d455747cb6dc7f443fbadc096db8')
    expect(usernameHash('rowan.42').equals(hash)).toBe(true)
    expect(usernameHash('rowan.43').equals(hash)).toBe(false)
  })
})

describe('canonicalUsername', () => {
  it('zero-pads the discriminator to two digits', () => {
    expect(canonicalUsername('rowan', 7)).toBe('rowan.07')
    expect(canonicalUsername('rowan', 42)).toBe('rowan.42')
    expect(canonicalUsername('rowan', 99)).toBe('rowan.99')
  })

  it.each([0, 100, -1, 1.5])('refuses discriminator %s', (discriminator) => {
    expect(() => canonicalUsername('rowan', discriminator)).toThrow(/discriminator/)
  })
})
