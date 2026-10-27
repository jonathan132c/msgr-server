import { KEMPublicKey, PublicKey } from '@signalapp/libsignal-client'
import { describe, expect, it } from 'vitest'
import { generateNativePrekeyVectors, libsignalVersion, loadRetainedPrekeyVectors } from '../testing/prekey-vectors.js'
import type { NativePrekeyVectors } from '../testing/prekey-vectors.js'
import {
  CURVE_KEY_TYPE,
  CURVE_PUBLIC_KEY_BYTES,
  CURVE_RAW_KEY_BYTES,
  KYBER_KEY_TYPE,
  KYBER_PUBLIC_KEY_BYTES,
  KYBER_RAW_KEY_BYTES,
  KYBER_SERIALIZED_KEY_BYTES,
  KeyFieldError,
  SIGNATURE_BYTES,
  parseKeyUpload,
} from './routes.js'
import type { KeyUploadBody } from './routes.js'

// MSGR-1.10-SERVER: the PUT /v1/keys parser against REAL native libsignal output.
// The pinned @signalapp/libsignal-client both measures the canonical formats here
// and produced the retained vectors (src/keys/native-prekey-vectors.json).

const bytes = (b64: string) => Uint8Array.from(Buffer.from(b64, 'base64'))
/** libsignal's serialized Kyber key from its raw wire form: the 0x08 type byte restored. */
const kyberSerialized = (b64: string) => Uint8Array.from([KYBER_KEY_TYPE, ...bytes(b64)])
const retained = loadRetainedPrekeyVectors()

/** A mutable deep copy of a vector body, as the route receives it. */
function bodyOf(vectors: NativePrekeyVectors): KeyUploadBody {
  return JSON.parse(JSON.stringify(vectors.body)) as KeyUploadBody
}

/** The KeyFieldError message parseKeyUpload throws for body, or undefined when it accepts. */
function rejection(body: KeyUploadBody): string | undefined {
  try {
    parseKeyUpload(body)
    return undefined
  } catch (err) {
    if (err instanceof KeyFieldError) return err.message
    throw err
  }
}

describe('native libsignal serialization (measured from the installed library)', () => {
  const fresh = generateNativePrekeyVectors(1)

  it('a Curve25519 public key serializes as type byte 0x05 + 32 raw bytes = 33, and travels serialized', () => {
    expect(fresh.formats.curve25519).toEqual({
      algorithm: 'Curve25519 (DJB)',
      typeByte: CURVE_KEY_TYPE,
      rawBytes: CURVE_RAW_KEY_BYTES,
      serializedBytes: CURVE_PUBLIC_KEY_BYTES,
      wireForm: 'serialized',
      wireBytes: CURVE_PUBLIC_KEY_BYTES,
    })
    expect([CURVE_KEY_TYPE, CURVE_PUBLIC_KEY_BYTES]).toEqual([0x05, 33])
  })

  it('a Kyber-1024 public key serializes as type byte 0x08 + 1568 raw bytes = 1569, and travels raw (1568)', () => {
    expect(fresh.formats.kyber1024).toEqual({
      algorithm: 'Kyber-1024',
      typeByte: KYBER_KEY_TYPE,
      rawBytes: KYBER_RAW_KEY_BYTES,
      serializedBytes: KYBER_SERIALIZED_KEY_BYTES,
      wireForm: 'raw',
      wireBytes: KYBER_PUBLIC_KEY_BYTES,
    })
    expect([KYBER_KEY_TYPE, KYBER_SERIALIZED_KEY_BYTES, KYBER_PUBLIC_KEY_BYTES]).toEqual([0x08, 1569, 1568])
  })

  it('an XEdDSA prekey signature over the serialized key is 64 bytes', () => {
    expect(fresh.formats.signature).toEqual({ algorithm: 'XEdDSA', signs: 'serialized public key', bytes: SIGNATURE_BYTES })
  })

  it('separates the type byte from the raw key material: libsignal reports the 32 bytes after 0x05 as the key', () => {
    const identity = PublicKey.deserialize(bytes(fresh.body.identityKey))
    expect(Buffer.from(identity.getPublicKeyBytes())).toEqual(Buffer.from(bytes(fresh.body.identityKey)).subarray(1))
    expect(identity.getPublicKeyBytes()).toHaveLength(CURVE_RAW_KEY_BYTES)
  })

  it('a fresh native body is accepted byte for byte', () => {
    const upload = parseKeyUpload(bodyOf(fresh))
    expect(upload.identityKey.toString('base64')).toBe(fresh.body.identityKey)
    expect(upload.pqLastResortPreKey.publicKey.toString('base64')).toBe(fresh.body.pqLastResortPreKey.publicKey)
  })
})

describe('retained native vectors (src/keys/native-prekey-vectors.json)', () => {
  it('were produced by the pinned libsignal version and declare public-only provenance', () => {
    expect(retained.provenance.library).toBe('@signalapp/libsignal-client')
    expect(retained.provenance.version).toBe(libsignalVersion())
    expect(retained.provenance.material).toBe('public-only')
    expect(retained.formats).toEqual(generateNativePrekeyVectors(0).formats)
  })

  it('are genuine libsignal keys: each parses natively and every signature verifies under the identity key', () => {
    const identity = PublicKey.deserialize(bytes(retained.body.identityKey))
    const ec = retained.body.signedPreKey
    expect(identity.verify(bytes(ec.publicKey), bytes(ec.signature))).toBe(true)
    for (const key of [retained.body.pqLastResortPreKey, ...retained.body.pqOneTimePreKeys]) {
      // A Kyber signature covers 0x08 || raw, never the raw wire bytes alone.
      expect(identity.verify(kyberSerialized(key.publicKey), bytes(key.signature)), `kyber keyId ${key.keyId}`).toBe(true)
      expect(identity.verify(bytes(key.publicKey), bytes(key.signature)), `kyber keyId ${key.keyId} raw`).toBe(false)
      expect(KEMPublicKey.deserialize(kyberSerialized(key.publicKey)).serialize()).toEqual(kyberSerialized(key.publicKey))
    }
    PublicKey.deserialize(bytes(ec.publicKey))
    for (const key of retained.body.oneTimePreKeys) PublicKey.deserialize(bytes(key.publicKey))
  })

  it('hold public material only: every value decodes to a public-key or signature length, no private-key field', () => {
    expect(JSON.stringify(retained)).not.toMatch(/private|secret/i)
    const lengths = new Set<number>()
    const visit = (value: unknown, key: string): void => {
      if (typeof value === 'string' && ['identityKey', 'publicKey', 'signature'].includes(key)) lengths.add(bytes(value).length)
      else if (value !== null && typeof value === 'object') for (const [k, v] of Object.entries(value)) visit(v, Array.isArray(value) ? key : k)
    }
    visit(retained.body, 'body')
    expect([...lengths].sort((a, b) => a - b)).toEqual([CURVE_PUBLIC_KEY_BYTES, SIGNATURE_BYTES, KYBER_PUBLIC_KEY_BYTES].sort((a, b) => a - b))
  })

  it('are accepted by the PUT /v1/keys parser, which keeps the exact bytes', () => {
    const upload = parseKeyUpload(bodyOf(retained))
    expect(upload.identityKey.toString('base64')).toBe(retained.body.identityKey)
    expect(upload.signedPreKey.signature.toString('base64')).toBe(retained.body.signedPreKey.signature)
    expect(upload.pqOneTimePreKeys.map((k) => k.publicKey.toString('base64'))).toEqual(retained.body.pqOneTimePreKeys.map((k) => k.publicKey))
  })
})

describe('PUT /v1/keys parser: distinct rejection boundaries', () => {
  type Edit = (body: KeyUploadBody, value: (b64: string) => string) => void
  const curveFields: Array<[string, Edit]> = [
    ['identityKey', (b, f) => { b.identityKey = f(b.identityKey) }],
    ['signedPreKey.publicKey', (b, f) => { b.signedPreKey.publicKey = f(b.signedPreKey.publicKey) }],
    ['oneTimePreKeys[1].publicKey', (b, f) => { const k = b.oneTimePreKeys[1]; if (k) k.publicKey = f(k.publicKey) }],
  ]
  const kyberFields: Array<[string, Edit]> = [
    ['pqLastResortPreKey.publicKey', (b, f) => { b.pqLastResortPreKey.publicKey = f(b.pqLastResortPreKey.publicKey) }],
    ['pqOneTimePreKeys[1].publicKey', (b, f) => { const k = b.pqOneTimePreKeys[1]; if (k) k.publicKey = f(k.publicKey) }],
  ]
  const keyFields = [
    ...curveFields.map(([f, e]) => [f, e, CURVE_PUBLIC_KEY_BYTES] as const),
    ...kyberFields.map(([f, e]) => [f, e, KYBER_PUBLIC_KEY_BYTES] as const),
  ]

  /** Rewrite one field's decoded bytes with fn; returns the refusal and the rewritten base64 value. */
  function refused(edit: Edit, fn: (buf: Buffer) => Buffer): { message: string | undefined, sent: string } {
    const body = bodyOf(retained)
    let sent = ''
    edit(body, (b64) => {
      sent = fn(Buffer.from(b64, 'base64')).toString('base64')
      return sent
    })
    return { message: rejection(body), sent }
  }

  it.each(curveFields)('wrong type: %s of the right length with a foreign type byte is refused', (field, edit) => {
    const { message, sent } = refused(edit, (buf) => Buffer.concat([Buffer.from([KYBER_KEY_TYPE]), buf.subarray(1)]))
    expect(message).toBe(`${field} must start with the Curve25519 key type byte 0x05`)
    expect(message).not.toContain(sent)
  })

  it.each(kyberFields)('type prefix vs raw: %s sent as libsignal\'s serialized 1569 bytes (0x08 first) is refused', (field, edit) => {
    const { message, sent } = refused(edit, (buf) => Buffer.concat([Buffer.from([KYBER_KEY_TYPE]), buf]))
    expect(message).toBe(`${field} must be the raw 1568-byte Kyber-1024 key without libsignal's 0x08 type byte`)
    expect(message).not.toContain(sent)
  })

  it.each(curveFields)('type prefix vs raw: %s sent as the bare 32 key bytes (no 0x05) is refused', (field, edit) => {
    const { message } = refused(edit, (buf) => buf.subarray(1))
    expect(message).toBe(`${field} must be base64 of ${CURVE_PUBLIC_KEY_BYTES} bytes`)
  })

  it.each(keyFields)('truncated: %s cut to half its length is refused', (field, edit, len) => {
    const { message } = refused(edit, (buf) => buf.subarray(0, Math.floor(buf.length / 2)))
    expect(message).toBe(`${field} must be base64 of ${len} bytes`)
  })

  it.each(keyFields)('wrong length: %s one byte short is refused', (field, edit, len) => {
    const { message } = refused(edit, (buf) => buf.subarray(0, buf.length - 1))
    expect(message).toBe(`${field} must be base64 of ${len} bytes`)
  })

  // Two bytes, not one: a raw Kyber key plus one byte is 1569 and would hit the serialized-form
  // refusal whenever its first key byte happens to be 0x08.
  it.each(keyFields)('wrong length: %s with two extra zero bytes is refused', (field, edit, len) => {
    const { message } = refused(edit, (buf) => Buffer.concat([buf, Buffer.from([0, 0])]))
    expect(message).toBe(`${field} must be base64 of ${len} bytes`)
  })

  it('a Kyber key where a Curve25519 key belongs, and the reverse, are refused', () => {
    const swapped = bodyOf(retained)
    swapped.signedPreKey.publicKey = retained.body.pqLastResortPreKey.publicKey
    expect(rejection(swapped)).toBe(`signedPreKey.publicKey must be base64 of ${CURVE_PUBLIC_KEY_BYTES} bytes`)
    const reversed = bodyOf(retained)
    reversed.pqLastResortPreKey.publicKey = retained.body.identityKey
    expect(rejection(reversed)).toBe(`pqLastResortPreKey.publicKey must be base64 of ${KYBER_PUBLIC_KEY_BYTES} bytes`)
  })

  it.each([
    ['63 bytes', (buf: Buffer) => buf.subarray(0, 63)],
    ['65 bytes', (buf: Buffer) => Buffer.concat([buf, Buffer.from([0])])],
  ])('a signature of %s is refused', (_what, fn) => {
    const body = bodyOf(retained)
    body.pqLastResortPreKey.signature = fn(Buffer.from(body.pqLastResortPreKey.signature, 'base64')).toString('base64')
    expect(rejection(body)).toBe(`pqLastResortPreKey.signature must be base64 of ${SIGNATURE_BYTES} bytes`)
  })

  it('malformed base64 (stray characters Buffer.from would silently drop) is refused', () => {
    const body = bodyOf(retained)
    body.identityKey = `${body.identityKey}!`
    expect(rejection(body)).toBe(`identityKey must be base64 of ${CURVE_PUBLIC_KEY_BYTES} bytes`)
  })
})
