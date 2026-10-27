import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { KEMKeyPair, PrivateKey } from '@signalapp/libsignal-client'

// Test support only (no *.test.ts suffix, so vitest never collects it as a suite).
// Plays a libsignal client building a PUT /v1/keys body (MSGR-1.10-SERVER): every
// key comes from the pinned native @signalapp/libsignal-client, never random bytes,
// and is put on the wire exactly as the shipped iOS/Android clients do (Curve25519
// serialized, Kyber-1024 raw without its type byte, signatures over the serialized
// key). Only PUBLIC material leaves this module: the key pairs stay in local
// variables and are dropped, so a written vector file cannot hold anything else.
//
// Regenerate the retained file from the repo root:
//   node --experimental-strip-types src/testing/prekey-vectors.ts src/keys/native-prekey-vectors.json

/** A one-time EC prekey as PUT /v1/keys takes it (base64 fields). */
export interface WireOneTimeVector {
  readonly keyId: number
  readonly publicKey: string
}

/** A prekey signed by the identity key (XEdDSA over the SERIALIZED public key). */
export interface WireSignedVector extends WireOneTimeVector {
  readonly signature: string
}

/** One public key format, as measured from native output, and how the wire carries it. */
export interface MeasuredFormat {
  readonly algorithm: string
  /** The leading type byte libsignal's serialize() writes before the raw key material. */
  readonly typeByte: number
  /** Raw key material after the type byte. */
  readonly rawBytes: number
  /** typeByte + raw material: libsignal's serialize() length. */
  readonly serializedBytes: number
  /** What PUT /v1/keys carries (base64-encoded): the serialized form or the raw material. */
  readonly wireForm: 'serialized' | 'raw'
  readonly wireBytes: number
}

/** A full, internally consistent PUT /v1/keys body plus its provenance. */
export interface NativePrekeyVectors {
  readonly provenance: {
    readonly library: '@signalapp/libsignal-client'
    readonly version: string
    readonly generator: 'src/testing/prekey-vectors.ts'
    readonly material: 'public-only'
    readonly note: string
  }
  readonly formats: {
    readonly curve25519: MeasuredFormat
    readonly kyber1024: MeasuredFormat
    readonly signature: { readonly algorithm: 'XEdDSA', readonly signs: 'serialized public key', readonly bytes: number }
  }
  readonly body: {
    readonly identityKey: string
    readonly signedPreKey: WireSignedVector
    readonly pqLastResortPreKey: WireSignedVector
    readonly oneTimePreKeys: readonly WireOneTimeVector[]
    readonly pqOneTimePreKeys: readonly WireSignedVector[]
  }
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')

function measure(algorithm: string, serialized: Uint8Array, wireForm: 'serialized' | 'raw'): MeasuredFormat {
  return {
    algorithm,
    typeByte: serialized[0] ?? -1,
    rawBytes: serialized.length - 1,
    serializedBytes: serialized.length,
    wireForm,
    wireBytes: wireForm === 'raw' ? serialized.length - 1 : serialized.length,
  }
}

/** The installed libsignal version, read from its own package.json (the pin in package-lock.json). */
export function libsignalVersion(): string {
  const file = createRequire(import.meta.url).resolve('@signalapp/libsignal-client/package.json')
  return (JSON.parse(readFileSync(file, 'utf8')) as { version: string }).version
}

/**
 * A fresh native PUT /v1/keys body with `n` one-time keys of each kind: an
 * identity key pair signs the signed EC prekey and every Kyber-1024 prekey,
 * exactly as a libsignal client does. Returns public material only.
 */
export function generateNativePrekeyVectors(n = 2): NativePrekeyVectors {
  const identity = PrivateKey.generate()
  const identityPublic = identity.getPublicKey().serialize()
  const signedEc = (keyId: number): WireSignedVector => {
    const serialized = PrivateKey.generate().getPublicKey().serialize()
    return { keyId, publicKey: b64(serialized), signature: b64(identity.sign(serialized)) }
  }
  let kyberSerialized: Uint8Array = new Uint8Array()
  const signedKyber = (keyId: number): WireSignedVector => {
    const serialized = KEMKeyPair.generate().getPublicKey().serialize()
    kyberSerialized = serialized
    // The wire drops the type byte; the signature still covers the serialized key.
    return { keyId, publicKey: b64(serialized.subarray(1)), signature: b64(identity.sign(serialized)) }
  }
  const signedPreKey = signedEc(1)
  const pqLastResortPreKey = signedKyber(500)
  const kyberFormat = measure('Kyber-1024', kyberSerialized, 'raw')
  return {
    provenance: {
      library: '@signalapp/libsignal-client',
      version: libsignalVersion(),
      generator: 'src/testing/prekey-vectors.ts',
      material: 'public-only',
      // Worded without the words the public-only test forbids anywhere in the file.
      note: 'Curve25519 keys are getPublicKey().serialize() of fresh native key pairs; Kyber-1024 keys are '
        + 'KEMKeyPair.generate().getPublicKey().serialize() with the leading 0x08 type byte removed; each '
        + 'signature is the identity key\'s XEdDSA signature over the serialized public key (0x08 || raw for '
        + 'Kyber). Only public keys and signatures are kept.',
    },
    formats: {
      curve25519: measure('Curve25519 (DJB)', identityPublic, 'serialized'),
      kyber1024: kyberFormat,
      signature: { algorithm: 'XEdDSA', signs: 'serialized public key', bytes: Buffer.from(signedPreKey.signature, 'base64').length },
    },
    body: {
      identityKey: b64(identityPublic),
      signedPreKey,
      pqLastResortPreKey,
      oneTimePreKeys: Array.from({ length: n }, (_, i) => ({ keyId: i + 1, publicKey: b64(PrivateKey.generate().getPublicKey().serialize()) })),
      pqOneTimePreKeys: Array.from({ length: n }, (_, i) => signedKyber(i + 1)),
    },
  }
}

/** The retained vectors committed beside the route (src/keys/native-prekey-vectors.json). */
export function loadRetainedPrekeyVectors(): NativePrekeyVectors {
  const here = dirname(fileURLToPath(import.meta.url))
  // Same relative location from src/testing and dist/testing; the JSON lives only in src.
  const file = resolve(here, '../../src/keys/native-prekey-vectors.json')
  return JSON.parse(readFileSync(file, 'utf8')) as NativePrekeyVectors
}

const invokedAs = process.argv[1]
if (invokedAs !== undefined && import.meta.url === pathToFileURL(resolve(invokedAs)).href) {
  const out = process.argv[2]
  if (out === undefined) {
    process.stderr.write('usage: node --experimental-strip-types src/testing/prekey-vectors.ts <output.json>\n')
    process.exit(2)
  }
  writeFileSync(out, `${JSON.stringify(generateNativePrekeyVectors(), null, 2)}\n`)
  process.stdout.write(`wrote native public prekey vectors to ${out}\n`)
}
