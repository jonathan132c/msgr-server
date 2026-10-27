import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MAX_DEVICE_ID, authenticatedDevice } from '../auth/device-auth.js'
import { TokenBuckets } from '../auth/rate-limit.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import { ONE_TIME_POOL_CAP } from './key-store.js'
import type { DeviceBundle, KeyStore, KeyUpload, OneTimeKey, SignedKey } from './key-store.js'

// Canonical wire formats of msgr-prekey-upload-v1 (MSGR-1.10), measured from native
// @signalapp/libsignal-client output (retained vectors: src/keys/native-prekey-vectors.json,
// re-measured by src/keys/native-serialization.test.ts). libsignal serializes every
// public key as ONE type byte followed by the raw key material. The wire differs by kind:
//   - Curve25519 keys travel SERIALIZED: type byte 0x05 + 32 raw bytes = 33 bytes.
//   - Kyber-1024 keys travel RAW: the 1568 bytes after libsignal's 0x08 type byte,
//     which is NOT sent (KEMPublicKey.serialize() is 1569 bytes). This is what the
//     shipped iOS (KyberWireKey) and Android (kyberBody) clients send; a receiver
//     restores 0x08 before KEMPublicKey.deserialize and signature verification.
//   - Every prekey signature is identity XEdDSA over the SERIALIZED key (so a Kyber
//     signature covers 0x08 || raw), 64 bytes. The server stores it, never verifies it.

/** libsignal's type byte for a Curve25519 (DJB) public key, sent on the wire (PublicKey.serialize()[0]; MSGR-1.10 native vectors). */
export const CURVE_KEY_TYPE = 0x05
/** Raw Curve25519 public key material after the type byte (MSGR-1.10 native vectors). */
export const CURVE_RAW_KEY_BYTES = 32
/** A Curve25519 public key on the wire: its serialized form, type byte + 32 raw bytes = 33 (MSGR-1.10 native vectors). */
export const CURVE_PUBLIC_KEY_BYTES = 1 + CURVE_RAW_KEY_BYTES
/** libsignal's type byte for a Kyber-1024 KEM public key, NOT sent on the wire (KEMPublicKey.serialize()[0]; MSGR-1.10 native vectors). */
export const KYBER_KEY_TYPE = 0x08
/** Raw Kyber-1024 public key material after the type byte (MSGR-1.10 native vectors). */
export const KYBER_RAW_KEY_BYTES = 1568
/** libsignal's serialized Kyber-1024 public key, type byte + 1568 raw bytes = 1569; refused on the wire (MSGR-1.10 native vectors). */
export const KYBER_SERIALIZED_KEY_BYTES = 1 + KYBER_RAW_KEY_BYTES
/** A Kyber-1024 public key on the wire: the raw 1568 bytes, no type byte (MSGR-1.5 length; format fixed by MSGR-1.10). */
export const KYBER_PUBLIC_KEY_BYTES = KYBER_RAW_KEY_BYTES
/** An XEdDSA signature by the identity key over a serialized prekey (PrivateKey.sign(); MSGR-1.10 native vectors). */
export const SIGNATURE_BYTES = 64
/** Largest keyId accepted: the prekey tables' key_id is a Postgres integer. */
export const MAX_KEY_ID = 2_147_483_647

/** What the key routes need from the composition root. */
export interface KeyRouteDeps {
  readonly keys: KeyStore
  /** Bundle fetches per caller per minute: config.bundleFetchPerMin (BUNDLE_FETCH_PER_MIN). */
  readonly bundleFetchPerMin: number
  /** Milliseconds clock for the bundle-fetch limiter; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

/** A one-time EC prekey on the wire: base64 fields. */
export interface WireOneTimeKey {
  keyId: number
  publicKey: string
}

/** A signed prekey on the wire: base64 public key and 64-byte XEdDSA signature. */
export interface WireSignedKey extends WireOneTimeKey {
  signature: string
}

/** The PUT /v1/keys body fields in wire order, each required and non-null (msgr-prekey-upload-v1; contracts/msgr-1-10-server.yaml). */
export const KEY_UPLOAD_FIELDS = ['identityKey', 'signedPreKey', 'pqLastResortPreKey', 'oneTimePreKeys', 'pqOneTimePreKeys'] as const

/** The PUT /v1/keys body (msgr-prekey-upload-v1): all five fields required, none nullable. */
export interface KeyUploadBody {
  identityKey: string
  signedPreKey: WireSignedKey
  pqLastResortPreKey: WireSignedKey
  oneTimePreKeys: WireOneTimeKey[]
  pqOneTimePreKeys: WireSignedKey[]
}

// Schema bounds are deliberately loose (exact byte lengths are checked after
// decoding, so the 400 can name the field); they only keep a hostile body from
// carrying megabytes of "key".
const base64 = (maxLength: number) => ({ type: 'string', minLength: 1, maxLength, pattern: '^[A-Za-z0-9+/]*={0,2}$' }) as const
const curveKey = base64(64)
const kyberKey = base64(2200)
// Exact 64-byte length is checked after decoding; the server does not verify the signature itself.
const signatureField = base64(128)
const keyIdField = { type: 'integer', minimum: 0, maximum: MAX_KEY_ID } as const

const signedKeySchema = (publicKey: ReturnType<typeof base64>) => ({
  type: 'object',
  additionalProperties: false,
  required: ['keyId', 'publicKey', 'signature'],
  properties: { keyId: keyIdField, publicKey, signature: signatureField },
}) as const

const oneTimeKeySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['keyId', 'publicKey'],
  properties: { keyId: keyIdField, publicKey: curveKey },
} as const

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

// Response shapes: binary fields go out as base64, as they came in.
const wireOneTimeOut = {
  type: 'object',
  additionalProperties: false,
  required: ['keyId', 'publicKey'],
  properties: { keyId: { type: 'integer' }, publicKey: { type: 'string' } },
} as const
const wireSignedOut = {
  type: 'object',
  additionalProperties: false,
  required: ['keyId', 'publicKey', 'signature'],
  properties: { keyId: { type: 'integer' }, publicKey: { type: 'string' }, signature: { type: 'string' } },
} as const

/** A field that failed post-schema validation; its message names the field (and index), never its value. */
export class KeyFieldError extends Error {}

/** Strict base64 to bytes; undefined when it does not round-trip (Buffer.from silently drops stray characters). */
function base64Bytes(value: string): Buffer | undefined {
  const buf = Buffer.from(value, 'base64')
  return buf.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '') ? buf : undefined
}

/** Decode a base64 field of exactly `bytes` bytes. */
function decode(value: string, field: string, bytes: number): Buffer {
  const buf = base64Bytes(value)
  if (buf === undefined || buf.length !== bytes) throw new KeyFieldError(`${field} must be base64 of ${bytes} bytes`)
  return buf
}

/**
 * A Curve25519 key: its 33-byte serialized form. Bare 32-byte key material, a
 * truncated or overlong value and a 33-byte value of another key type are all
 * refused, each with a message naming the field and never the value.
 */
function decodeCurveKey(value: string, field: string): Buffer {
  const buf = decode(value, field, CURVE_PUBLIC_KEY_BYTES)
  if (buf[0] !== CURVE_KEY_TYPE) throw new KeyFieldError(`${field} must start with the Curve25519 key type byte 0x05`)
  return buf
}

/**
 * A Kyber-1024 key: the raw 1568 bytes. libsignal's 1569-byte serialized form
 * (0x08 type byte first) gets its own refusal, so a client sending serialize()
 * unmodified learns exactly what to strip; any other length is refused as such.
 * Raw ML-KEM material carries no type marker, so nothing finer can be checked
 * without parsing the key, which the relay deliberately never does.
 */
function decodeKyberKey(value: string, field: string): Buffer {
  const buf = base64Bytes(value)
  if (buf !== undefined && buf.length === KYBER_SERIALIZED_KEY_BYTES && buf[0] === KYBER_KEY_TYPE) {
    throw new KeyFieldError(`${field} must be the raw 1568-byte Kyber-1024 key without libsignal's 0x08 type byte`)
  }
  return decode(value, field, KYBER_PUBLIC_KEY_BYTES)
}

function decodeSigned(key: WireSignedKey, field: string, decodeKey: (value: string, field: string) => Buffer): SignedKey {
  return {
    keyId: key.keyId,
    publicKey: decodeKey(key.publicKey, `${field}.publicKey`),
    signature: decode(key.signature, `${field}.signature`, SIGNATURE_BYTES),
  }
}

function uniqueIds(keys: readonly { keyId: number }[], field: string): void {
  const seen = new Set<number>()
  keys.forEach((key, i) => {
    if (seen.has(key.keyId)) throw new KeyFieldError(`${field}[${i}].keyId repeats an earlier keyId`)
    seen.add(key.keyId)
  })
}

/**
 * Decode a schema-valid PUT /v1/keys body into stored bytes, enforcing the
 * canonical wire formats (33-byte serialized Curve25519 keys, raw 1568-byte
 * Kyber-1024 keys, 64-byte signatures) and unique keyIds. Throws
 * KeyFieldError naming the first offending field.
 */
export function parseKeyUpload(body: KeyUploadBody): KeyUpload {
  uniqueIds(body.oneTimePreKeys, 'oneTimePreKeys')
  uniqueIds(body.pqOneTimePreKeys, 'pqOneTimePreKeys')
  return {
    identityKey: decodeCurveKey(body.identityKey, 'identityKey'),
    signedPreKey: decodeSigned(body.signedPreKey, 'signedPreKey', decodeCurveKey),
    pqLastResortPreKey: decodeSigned(body.pqLastResortPreKey, 'pqLastResortPreKey', decodeKyberKey),
    oneTimePreKeys: body.oneTimePreKeys.map((key, i) => ({
      keyId: key.keyId,
      publicKey: decodeCurveKey(key.publicKey, `oneTimePreKeys[${i}].publicKey`),
    })),
    pqOneTimePreKeys: body.pqOneTimePreKeys.map((key, i) => decodeSigned(key, `pqOneTimePreKeys[${i}]`, decodeKyberKey)),
  }
}

function toWireOneTime(key: OneTimeKey): WireOneTimeKey {
  return { keyId: key.keyId, publicKey: key.publicKey.toString('base64') }
}

function toWireSigned(key: SignedKey): WireSignedKey {
  return { ...toWireOneTime(key), signature: key.signature.toString('base64') }
}

function toWireDevice(device: DeviceBundle) {
  return {
    deviceId: device.deviceId,
    registrationId: device.registrationId,
    signedPreKey: toWireSigned(device.signedPreKey),
    ...(device.preKey === undefined ? {} : { preKey: toWireOneTime(device.preKey) }),
    pqPreKey: toWireSigned(device.pqPreKey),
  }
}

/**
 * The prekey routes (MSGR-1.5): PUT /v1/keys, GET /v1/keys/count and
 * GET /v1/keys/:aci/:deviceId. Register them only inside the scope that
 * installs device auth and the rate limiter (buildApp does); the bundle fetch
 * adds its own, tighter per-caller limiter on top, to blunt one-time-key
 * exhaustion by a single account.
 */
export function registerKeyRoutes(scope: FastifyInstance, deps: KeyRouteDeps): void {
  scope.put<{ Body: KeyUploadBody }>(
    `${API_PREFIX}/keys`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...KEY_UPLOAD_FIELDS],
          properties: {
            identityKey: curveKey,
            signedPreKey: signedKeySchema(curveKey),
            pqLastResortPreKey: signedKeySchema(kyberKey),
            // One batch can never exceed the pool on its own; the store checks the sum.
            oneTimePreKeys: { type: 'array', maxItems: ONE_TIME_POOL_CAP, items: oneTimeKeySchema },
            pqOneTimePreKeys: { type: 'array', maxItems: ONE_TIME_POOL_CAP, items: signedKeySchema(kyberKey) },
          },
        },
        response: { 204: noContent, 409: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const { body } = request
      let upload: KeyUpload
      try {
        upload = parseKeyUpload(body)
      } catch (err) {
        if (err instanceof KeyFieldError) return sendError(request, reply, 400, 'VALIDATION_FAILED', err.message)
        throw err
      }

      const device = authenticatedDevice(request)
      const result = await deps.keys.setKeys(device.aci, device.deviceId, upload)
      switch (result.kind) {
        case 'stored':
          return reply.status(204).send()
        case 'identity-mismatch':
          return sendError(request, reply, 409, 'IDENTITY_KEY_MISMATCH', 'identityKey differs from the registered identity key')
        case 'pool-full':
          return sendError(
            request,
            reply,
            409,
            'PREKEY_POOL_FULL',
            `${result.pool} pool holds ${result.stored} keys; a device may store at most ${ONE_TIME_POOL_CAP}`,
          )
      }
    },
  )

  scope.get(
    `${API_PREFIX}/keys/count`,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['oneTime', 'pqOneTime'],
            properties: { oneTime: { type: 'integer', minimum: 0 }, pqOneTime: { type: 'integer', minimum: 0 } },
          },
          ...authedErrors,
        },
      },
    },
    async (request) => {
      const device = authenticatedDevice(request)
      return deps.keys.counts(device.aci, device.deviceId)
    },
  )

  const fetches = new TokenBuckets(deps.bundleFetchPerMin, deps.now)
  // Keyed per calling ACCOUNT, not per device: a second linked device must not double the budget.
  async function bundleFetchLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const result = fetches.take(authenticatedDevice(request).aci)
    return result.allowed ? undefined : sendRateLimited(request, reply, result.retryAfter)
  }

  scope.get<{ Params: { aci: string, deviceId: string } }>(
    `${API_PREFIX}/keys/:aci/:deviceId`,
    {
      // Route-level preHandlers run after the scope's, so device auth has set request.device.
      preHandler: bundleFetchLimit,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['aci', 'deviceId'],
          properties: {
            aci: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
            // coerceTypes is off, so a path segment is always a string: '*' or a device id without leading zeros.
            deviceId: { type: 'string', pattern: '^(\\*|[1-9][0-9]{0,4})$' },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['identityKey', 'devices'],
            properties: {
              identityKey: { type: 'string' },
              devices: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['deviceId', 'registrationId', 'signedPreKey', 'pqPreKey'],
                  properties: {
                    deviceId: { type: 'integer' },
                    registrationId: { type: 'integer' },
                    signedPreKey: wireSignedOut,
                    preKey: wireOneTimeOut,
                    pqPreKey: wireSignedOut,
                  },
                },
              },
            },
          },
          404: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const { aci, deviceId: rawDeviceId } = request.params
      const deviceId = rawDeviceId === '*' ? '*' : Number(rawDeviceId)
      if (deviceId !== '*' && deviceId > MAX_DEVICE_ID) {
        return sendError(request, reply, 400, 'VALIDATION_FAILED', `deviceId must be '*' or at most ${MAX_DEVICE_ID}`)
      }
      const result = await deps.keys.takeBundles(aci.toLowerCase(), deviceId)
      if (result.kind === 'not-found') {
        // One answer for a missing account, a missing device and a device with no keys.
        return sendError(request, reply, 404, 'NOT_FOUND', 'no prekeys for that account and device')
      }
      return {
        identityKey: result.identityKey.toString('base64'),
        devices: result.devices.map(toWireDevice),
      }
    },
  )
}
