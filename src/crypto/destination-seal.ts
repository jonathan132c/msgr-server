import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

// AES-256-GCM: 12-byte random nonce, 16-byte tag, stored as nonce | tag | ciphertext.
const NONCE_BYTES = 12
const TAG_BYTES = 16

/** HKDF info label: domain-separates the sealing key from any other use of its input secret. */
export const DESTINATION_SEAL_INFO = 'msgr registration destination seal v1'

function sealKey(secret: string): Buffer {
  if (secret === '') throw new Error('destination seal: secret must not be empty')
  return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), DESTINATION_SEAL_INFO, 32))
}

/**
 * Encrypt the E.164 destination a registration session must send its codes
 * to. The code route's body carries no number, so the session has to keep a
 * way to reach it for up to 15 minutes; it keeps it sealed (never plaintext in
 * the database), bound to the session id as AAD so a sealed value cannot be
 * replayed onto another row, and the row clears it once verified or burned.
 * The key is derived via HKDF from MSGR_DESTINATION_SEAL_SECRET
 * (config.destinationSealSecret) — never from NUMBER_HASH_PEPPER, which
 * MSGR-2.3-SERVER serves to authenticated devices for contact discovery and
 * which would therefore let any device open a sealed destination. Rows sealed
 * under the old pepper-derived key no longer open after that change; they are
 * at most 15 minutes old, so a session caught across the deploy just restarts.
 */
export function sealDestination(e164: string, sessionId: string, secret: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES)
  const cipher = createCipheriv('aes-256-gcm', sealKey(secret), nonce)
  cipher.setAAD(Buffer.from(sessionId, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(e164, 'utf8'), cipher.final()])
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext])
}

/** Decrypt a sealDestination value for the same session id; throws if it was tampered with or moved. */
export function openDestination(sealed: Buffer, sessionId: string, secret: string): string {
  if (sealed.length <= NONCE_BYTES + TAG_BYTES) throw new Error('destination seal: truncated')
  const decipher = createDecipheriv('aes-256-gcm', sealKey(secret), sealed.subarray(0, NONCE_BYTES))
  decipher.setAAD(Buffer.from(sessionId, 'utf8'))
  decipher.setAuthTag(sealed.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES))
  return Buffer.concat([decipher.update(sealed.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8')
}
