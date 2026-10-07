import { randomInt } from 'node:crypto'
import { hash, verify } from '@node-rs/argon2'

/** Digits in a registration verification code. */
export const CODE_DIGITS = 6

/**
 * Mint a verification code: CODE_DIGITS decimal digits drawn uniformly from
 * node:crypto's CSPRNG (randomInt rejects modulo bias), zero-padded so
 * '000123' is as likely as any other code.
 */
export function mintCode(): string {
  return String(randomInt(0, 10 ** CODE_DIGITS)).padStart(CODE_DIGITS, '0')
}

/**
 * Argon2id hash (PHC string) of a code at the configured memory cost
 * (config.argon2MemoryKib). The algorithm is not passed explicitly because
 * @node-rs/argon2 exports it as an ambient const enum, which isolatedModules
 * cannot read; Argon2id is the library default and code-hash.test.ts pins
 * the '$argon2id$' prefix so a default change cannot slip through.
 */
export async function hashCode(code: string, memoryKib: number): Promise<string> {
  return hash(code, { memoryCost: memoryKib })
}

/**
 * Verify a code against its stored Argon2id hash. The library recomputes the
 * hash with the stored parameters and compares in constant time; a malformed
 * stored hash counts as a mismatch rather than an exception.
 */
export async function verifyCode(code: string, storedHash: string): Promise<boolean> {
  try {
    return await verify(storedHash, code)
  } catch {
    return false
  }
}
