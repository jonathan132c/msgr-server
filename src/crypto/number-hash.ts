import { createHmac } from 'node:crypto'

/** Byte length of a number_hash: one HMAC-SHA256 digest, stored as bytea. */
export const NUMBER_HASH_BYTES = 32

/**
 * The only form a phone number is ever persisted in: HMAC-SHA256 over the
 * E.164 string, keyed by the server pepper (config.numberHashPepper). The
 * pepper makes the hash unguessable without the server secret, so a leaked
 * accounts table cannot be reversed by enumerating the E.164 space. The raw
 * number exists only as this argument — never a column, never a log field.
 */
export function numberHash(e164: string, pepper: string): Buffer {
  if (pepper === '') throw new Error('numberHash: pepper must not be empty')
  return createHmac('sha256', pepper).update(e164, 'utf8').digest()
}
