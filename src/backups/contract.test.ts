import { hkdfSync } from 'node:crypto'
import { PrivateKey } from '@signalapp/libsignal-client'
import { describe, expect, it } from 'vitest'
import { canonicalString, isBackupPublicKey, verifyBackupSignature } from './signature.js'

// The MSGR-9.1-SERVER secure-backup contract's test vector, shared verbatim with
// MSGR-9.2-ANDROID and MSGR-9.3-IOS. The recovery-key decoding and the HKDF
// derivations live ONLY here, in a test: the server never sees a recovery key
// or an archiveKey, and production src/ must hold no code that derives one.
// This pins that the key the server verifies with is the one both clients
// derive, so a backup signed on either client is accepted here.

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
const VECTOR_KEY = 'aaas ea2e awda qcaj bifs 2diq b6ib cesv cskt nf22 depb yha7 d2ru aijc enuc kjth'

/** 64 characters, 5 bits each, most-significant first; case-insensitive, spaces ignored. */
function decodeRecoveryKey(text: string): Buffer {
  const chars = text.replace(/ /g, '').toLowerCase()
  if (chars.length !== 64) throw new Error('a recovery key is 64 characters')
  let bits = ''
  for (const ch of chars) {
    const value = ALPHABET.indexOf(ch)
    if (value < 0) throw new Error(`not in the alphabet: ${ch}`)
    bits += value.toString(2).padStart(5, '0')
  }
  return Buffer.from(bits.match(/.{8}/g)?.map((byte) => parseInt(byte, 2)) ?? [])
}

function derive(material: Buffer, info: string, length: number): Buffer {
  return Buffer.from(hkdfSync('sha256', material, Buffer.alloc(0), Buffer.from(info, 'utf8'), length))
}

describe('secure-backup contract test vector (MSGR-9.1-SERVER)', () => {
  const material = Buffer.from(Array.from({ length: 40 }, (_, i) => i))

  it('decodes the vector recovery key to bytes 0x00..0x27, case-insensitively and ignoring spaces', () => {
    expect(decodeRecoveryKey(VECTOR_KEY)).toEqual(material)
    expect(decodeRecoveryKey(VECTOR_KEY.toUpperCase().replace(/ /g, ''))).toEqual(material)
  })

  it('derives the vector backupId and archiveKey with HKDF-SHA256 over an empty salt', () => {
    expect(derive(material, 'msgr-backup-id', 16).toString('hex')).toBe('1d35735be65c4f316e4f126dfde2c761')
    expect(derive(material, 'msgr-backup-archive', 32).toString('hex')).toBe('3e052c884616801865e10b43e26b18f2c32d3c4ee3fa1ef2b6a5b36de2089d7d')
  })

  it('derives the vector auth public key, and the server verifies a signature made with its private key', () => {
    const privateKey = PrivateKey.deserialize(Uint8Array.from(derive(material, 'msgr-backup-auth', 32)))
    const publicKey = Buffer.from(privateKey.getPublicKey().serialize())
    expect(publicKey.toString('hex')).toBe('05c08c48368553212556fefa28c5fbf52b47d7c2a6f90fe80c55a1dd1699a5d206')
    expect(isBackupPublicKey(publicKey)).toBe(true)

    const message = canonicalString('GET', '/v1/backups/info', '1760000000000', Buffer.alloc(0))
    const signature = Buffer.from(privateKey.sign(Uint8Array.from(message)))
    expect(verifyBackupSignature(publicKey, message, signature)).toBe(true)
  })
})
