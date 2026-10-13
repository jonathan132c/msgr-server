import { PrivateKey } from '@signalapp/libsignal-client'
import { describe, expect, it } from 'vitest'
import {
  BACKUP_TIMESTAMP_SKEW_MS,
  canonicalString,
  decodeExactBase64,
  isBackupPublicKey,
  parseBackupId,
  verifyBackupSignature,
} from './signature.js'

describe('canonicalString (MSGR-9.1-SERVER contract)', () => {
  it('is METHOD, path and query, timestamp and the lowercase hex SHA-256 of the body, newline-separated', () => {
    const body = Buffer.from('{"contentLength":1}')
    expect(canonicalString('post', '/v1/backups/upload-url', '1760000000000', body).toString('utf8')).toBe(
      // sha256('{"contentLength":1}')
      'POST\n/v1/backups/upload-url\n1760000000000\n9b5de025d2e4b29606aa2a5b7105e9b92c7bb0e7249a503a0e59938df543abb2',
    )
  })

  it('hashes an absent body as the SHA-256 of zero bytes', () => {
    expect(canonicalString('GET', '/v1/backups/info?x=1', '5', Buffer.alloc(0)).toString('utf8')).toBe(
      'GET\n/v1/backups/info?x=1\n5\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    )
  })

  it('has a 5-minute timestamp window', () => {
    expect(BACKUP_TIMESTAMP_SKEW_MS).toBe(5 * 60 * 1000)
  })
})

describe('parseBackupId', () => {
  const id = Buffer.from('1d35735be65c4f316e4f126dfde2c761', 'hex')

  it('decodes standard base64 of exactly 16 bytes', () => {
    expect(parseBackupId(id.toString('base64'))?.equals(id)).toBe(true)
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['15 bytes', Buffer.alloc(15, 1).toString('base64')],
    ['17 bytes', Buffer.alloc(17, 1).toString('base64')],
    ['url-safe alphabet', Buffer.alloc(16, 0xfb).toString('base64url')],
    ['unpadded', id.toString('base64').replace(/=+$/, '')],
    ['non-canonical trailing bits (decodes to the same bytes)', `${id.toString('base64').slice(0, 21)}R==`],
    ['surrounding space', ` ${id.toString('base64')}`],
  ])('refuses %s', (_label, value) => {
    expect(parseBackupId(value)).toBeUndefined()
  })
})

describe('decodeExactBase64 / isBackupPublicKey', () => {
  it('accepts only a 33-byte key starting 0x05', () => {
    const key = Buffer.from(PrivateKey.generate().getPublicKey().serialize())
    expect(isBackupPublicKey(key)).toBe(true)
    expect(decodeExactBase64(key.toString('base64'), 33)?.equals(key)).toBe(true)
    expect(isBackupPublicKey(Buffer.concat([Buffer.from([6]), key.subarray(1)]))).toBe(false)
    expect(isBackupPublicKey(key.subarray(1))).toBe(false)
  })
})

describe('verifyBackupSignature', () => {
  const key = PrivateKey.generate()
  const publicKey = Buffer.from(key.getPublicKey().serialize())
  const message = canonicalString('DELETE', '/v1/backups', '1', Buffer.alloc(0))
  const signature = Buffer.from(key.sign(Uint8Array.from(message)))

  it('accepts a libsignal signature by the registered key over the message', () => {
    expect(signature).toHaveLength(64)
    expect(verifyBackupSignature(publicKey, message, signature)).toBe(true)
  })

  it('refuses another key, another message and a flipped signature bit', () => {
    const other = Buffer.from(PrivateKey.generate().getPublicKey().serialize())
    expect(verifyBackupSignature(other, message, signature)).toBe(false)
    expect(verifyBackupSignature(publicKey, canonicalString('DELETE', '/v1/backups', '2', Buffer.alloc(0)), signature)).toBe(false)
    const flipped = Buffer.from(signature)
    flipped[10] = (flipped[10] ?? 0) ^ 1
    expect(verifyBackupSignature(publicKey, message, flipped)).toBe(false)
  })

  it.each([
    ['a 32-byte key', Buffer.alloc(32, 9), signature],
    ['a wrong-type key', Buffer.concat([Buffer.from([6]), publicKey.subarray(1)]), signature],
    ['an empty key', Buffer.alloc(0), signature],
    ['a short signature', publicKey, signature.subarray(0, 63)],
    ['an empty signature', publicKey, Buffer.alloc(0)],
  ])('returns false, never throws, for %s', (_label, key33, sig) => {
    expect(verifyBackupSignature(key33, message, sig)).toBe(false)
  })
})
