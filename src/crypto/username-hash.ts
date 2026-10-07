import { createHash } from 'node:crypto'

/** Byte length of a username_hash: one SHA-256 digest, stored as bytea. */
export const USERNAME_HASH_BYTES = 32

/** Discriminators run 01..99 (ticket MSGR-2.1-SERVER: "two-digit discriminator"). */
export const MIN_DISCRIMINATOR = 1
/** Discriminators run 01..99 (ticket MSGR-2.1-SERVER: "two-digit discriminator"). */
export const MAX_DISCRIMINATOR = 99

/** The canonical username for a case-folded nickname and its discriminator: "rowan.07". */
export function canonicalUsername(nickname: string, discriminator: number): string {
  if (!Number.isInteger(discriminator) || discriminator < MIN_DISCRIMINATOR || discriminator > MAX_DISCRIMINATOR) {
    throw new Error(`canonicalUsername: discriminator must be ${MIN_DISCRIMINATOR}-${MAX_DISCRIMINATOR}`)
  }
  return `${nickname}.${String(discriminator).padStart(2, '0')}`
}

/**
 * username_hash: plain, unpeppered SHA-256 over the canonical username's UTF-8
 * bytes. Unpeppered on purpose — a client computes the same digest
 * (hex(sha256("rowan.42"))) to look a username up, so the server never sees
 * the looked-up name. Usernames are public handles, not secrets; the hash
 * only keeps them out of request URLs and logs.
 */
export function usernameHash(canonical: string): Buffer {
  return createHash('sha256').update(canonical, 'utf8').digest()
}
