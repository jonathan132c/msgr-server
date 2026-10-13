import { createHash } from 'node:crypto'
import { PublicKey } from '@signalapp/libsignal-client'

// The secure-backup request signature (MSGR-9.1-SERVER contract, shared with
// MSGR-9.2-ANDROID and MSGR-9.3-IOS). A backup has no account and no device
// credential, so a wiped phone can restore from its recovery key alone: every
// request after PUT /v1/backups/auth proves possession of the auth private key
// the client derived from that recovery key by signing
//   UTF-8 "<METHOD>\n<path and query>\n<timestamp ms>\n<lowercase hex SHA-256 of the body>"
// with libsignal's XEdDSA, and the server verifies it against the 33-byte
// public key it registered.
//
// LICENSING NOTE: @signalapp/libsignal-client is AGPL-3.0-only, which the repo
// invariant ("Do not copy or link Signal's AGPL code") warns against; the
// ticket mandates it for verification. verifyBackupSignature below is its ONLY
// production touchpoint, so swapping it for a node:crypto XEdDSA verifier
// (Montgomery u -> Edwards y with the sign bit from signature[63], then an
// Ed25519 verify) changes this one file.

/** The base64 backupId header (ticket MSGR-9.1-SERVER contract). */
export const BACKUP_ID_HEADER = 'x-backup-id'

/** The request timestamp header, milliseconds since the epoch (ticket MSGR-9.1-SERVER contract). */
export const BACKUP_TIMESTAMP_HEADER = 'x-backup-timestamp'

/** The base64 XEdDSA signature header (ticket MSGR-9.1-SERVER contract). */
export const BACKUP_SIGNATURE_HEADER = 'x-backup-signature'

/** How far a signed timestamp may be from the server clock, either way: 5 minutes (ticket MSGR-9.1-SERVER). */
export const BACKUP_TIMESTAMP_SKEW_MS = 300_000

/** A backupId's length in bytes: HKDF-SHA256 output, info msgr-backup-id (ticket MSGR-9.1-SERVER contract). */
export const BACKUP_ID_BYTES = 16

/** A serialized libsignal public key: 0x05 followed by the 32-byte X25519 key (ticket MSGR-9.1-SERVER contract). */
export const BACKUP_PUBLIC_KEY_BYTES = 33

/** The libsignal type byte a serialized Curve25519 public key starts with. */
export const DJB_KEY_TYPE = 0x05

/** The exact bytes a client signs for one request (ticket MSGR-9.1-SERVER contract). */
export function canonicalString(method: string, pathAndQuery: string, timestampMs: string, body: Buffer): Buffer {
  const bodyHash = createHash('sha256').update(body).digest('hex')
  return Buffer.from(`${method.toUpperCase()}\n${pathAndQuery}\n${timestampMs}\n${bodyHash}`, 'utf8')
}

/**
 * Strict standard base64: decodes only when the value is the canonical
 * encoding of exactly `length` bytes, so one byte string has one spelling and
 * a url-safe, unpadded or whitespace-padded variant is refused.
 */
export function decodeExactBase64(value: string | undefined, length: number): Buffer | undefined {
  if (value === undefined || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined
  const bytes = Buffer.from(value, 'base64')
  if (bytes.length !== length || bytes.toString('base64') !== value) return undefined
  return bytes
}

/** The 16-byte backupId an X-Backup-Id header names, or undefined for anything else. */
export function parseBackupId(header: string | undefined): Buffer | undefined {
  return decodeExactBase64(header, BACKUP_ID_BYTES)
}

/** True when `key` has the shape of a serialized libsignal Curve25519 public key (33 bytes, 0x05 first). */
export function isBackupPublicKey(key: Buffer): boolean {
  return key.length === BACKUP_PUBLIC_KEY_BYTES && key[0] === DJB_KEY_TYPE
}

/**
 * True when `signature` is a valid XEdDSA signature by `publicKey` over
 * `message`. A malformed key or signature is false, never a throw: every
 * failure must reach the caller's single fixed 401.
 */
export function verifyBackupSignature(publicKey: Buffer, message: Buffer, signature: Buffer): boolean {
  try {
    // Copies: libsignal's typings take ArrayBuffer-backed arrays, and a Buffer may share a pool.
    return PublicKey.deserialize(Uint8Array.from(publicKey)).verify(Uint8Array.from(message), Uint8Array.from(signature))
  } catch {
    return false
  }
}
