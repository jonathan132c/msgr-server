import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { MAX_DEVICE_ID, authenticatedDevice } from '../auth/device-auth.js'
import { TokenBuckets } from '../auth/rate-limit.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import { ONE_TIME_POOL_CAP } from './key-store.js'
import type { DeviceBundle, KeyStore, KeyUpload, OneTimeKey, SignedKey } from './key-store.js'

/** A serialised Curve25519 public key: libsignal's 1-byte type prefix + 32 bytes (MSGR spec, ticket MSGR-1.5). */
export const CURVE_PUBLIC_KEY_BYTES = 33
/** A serialised Kyber-1024 public key: libsignal's 1-byte type prefix + 1567 bytes (MSGR spec, ticket MSGR-1.5). */
export const KYBER_PUBLIC_KEY_BYTES = 1568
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

interface WireOneTimeKey {
  keyId: number
  publicKey: string
}

interface WireSignedKey extends WireOneTimeKey {
  signature: string
}

interface KeyUploadBody {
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
// XEdDSA signatures are 64 bytes; the server only checks one is present.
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
class KeyFieldError extends Error {}

/**
 * Decode a base64 field and require exactly `bytes` bytes (any length >= 1
 * when bytes is undefined). Buffer.from is lenient — it drops stray trailing
 * characters — so the value must also round-trip, padding aside.
 */
function decode(value: string, field: string, bytes?: number): Buffer {
  const buf = Buffer.from(value, 'base64')
  const canonical = buf.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
  if (!canonical || buf.length === 0 || (bytes !== undefined && buf.length !== bytes)) {
    throw new KeyFieldError(bytes === undefined ? `${field} must be non-empty base64` : `${field} must be base64 of ${bytes} bytes`)
  }
  return buf
}

function decodeSigned(key: WireSignedKey, field: string, bytes: number): SignedKey {
  return {
    keyId: key.keyId,
    publicKey: decode(key.publicKey, `${field}.publicKey`, bytes),
    signature: decode(key.signature, `${field}.signature`),
  }
}

function uniqueIds(keys: readonly { keyId: number }[], field: string): void {
  const seen = new Set<number>()
  keys.forEach((key, i) => {
    if (seen.has(key.keyId)) throw new KeyFieldError(`${field}[${i}].keyId repeats an earlier keyId`)
    seen.add(key.keyId)
  })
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
          required: ['identityKey', 'signedPreKey', 'pqLastResortPreKey', 'oneTimePreKeys', 'pqOneTimePreKeys'],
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
        uniqueIds(body.oneTimePreKeys, 'oneTimePreKeys')
        uniqueIds(body.pqOneTimePreKeys, 'pqOneTimePreKeys')
        upload = {
          identityKey: decode(body.identityKey, 'identityKey', CURVE_PUBLIC_KEY_BYTES),
          signedPreKey: decodeSigned(body.signedPreKey, 'signedPreKey', CURVE_PUBLIC_KEY_BYTES),
          pqLastResortPreKey: decodeSigned(body.pqLastResortPreKey, 'pqLastResortPreKey', KYBER_PUBLIC_KEY_BYTES),
          oneTimePreKeys: body.oneTimePreKeys.map((key, i) => ({
            keyId: key.keyId,
            publicKey: decode(key.publicKey, `oneTimePreKeys[${i}].publicKey`, CURVE_PUBLIC_KEY_BYTES),
          })),
          pqOneTimePreKeys: body.pqOneTimePreKeys.map((key, i) =>
            decodeSigned(key, `pqOneTimePreKeys[${i}]`, KYBER_PUBLIC_KEY_BYTES),
          ),
        }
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
