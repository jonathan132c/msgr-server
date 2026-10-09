import type { FastifyInstance } from 'fastify'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { PROVISIONING_ADDRESS_LENGTH } from './registry.js'
import type { ProvisioningRegistry } from './registry.js'

/** Largest PUT /provisioning/{address} body in bytes (MSGR spec device-linking contract: "at most 16 KiB"). */
export const MAX_PROVISIONING_BODY_BYTES = 16 * 1024

/** What the provisioning relay route needs from the composition root. */
export interface ProvisioningRouteDeps {
  readonly provisioning: Pick<ProvisioningRegistry, 'deliver'>
}

/**
 * The PUT /provisioning/{address} body (MSGR spec device-linking contract):
 * {ephemeralPublicKey: base64 of 33 bytes, nonce: base64 of 12 bytes,
 * ciphertext: base64 of ciphertext + 16-byte tag}. The server checks SHAPE
 * only; it has no key that could open the ciphertext.
 */
interface ProvisioningEnvelope {
  ephemeralPublicKey: string
  nonce: string
  ciphertext: string
}

export const provisioningEnvelopeSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['ephemeralPublicKey', 'nonce', 'ciphertext'],
  properties: {
    // 33 bytes is exactly 44 base64 characters, no padding.
    ephemeralPublicKey: { type: 'string', pattern: '^[A-Za-z0-9+/]{44}$' },
    // 12 bytes is exactly 16 base64 characters, no padding.
    nonce: { type: 'string', pattern: '^[A-Za-z0-9+/]{16}$' },
    // At least the 16-byte tag (24 characters); the route's bodyLimit is the real bound.
    ciphertext: { type: 'string', minLength: 24, maxLength: MAX_PROVISIONING_BODY_BYTES, pattern: '^[A-Za-z0-9+/]*={0,2}$' },
  },
} as const

const noContent = { type: 'null' } as const

// WHY (ticket MSGR-11.4-SERVER, MSGR-7.1 review): Fastify's info-level access
// lines ('incoming request' / 'request completed') carry req.url, and on this
// route the URL is the live provisioning address. warn drops only those two
// lines; app.ts's error handler still logs a 5xx at error, with err only and no
// URL. The same trade-off as block-routes.ts's TARGET_IN_URL_LOG_LEVEL.
const ADDRESS_IN_URL_LOG_LEVEL = 'warn'

/**
 * PUT /v1/provisioning/:address (MSGR-7.1): the phone, device-authenticated,
 * relays one opaque envelope to the new device's provisioning socket. The
 * envelope is forwarded and forgotten — never stored, never logged (its
 * fields are in app.ts REDACTED_FIELDS for the same reason) — and neither is
 * the address in its URL (the route's access lines are dropped). Register it only
 * inside the scope that installs device auth and the rate limiter.
 */
export function registerProvisioningRoutes(scope: FastifyInstance, deps: ProvisioningRouteDeps): void {
  scope.put<{ Params: { address: string }, Body: ProvisioningEnvelope }>(
    `${API_PREFIX}/provisioning/:address`,
    {
      bodyLimit: MAX_PROVISIONING_BODY_BYTES,
      logLevel: ADDRESS_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['address'],
          properties: { address: { type: 'string', pattern: `^[A-Za-z0-9_-]{${PROVISIONING_ADDRESS_LENGTH}}$` } },
        },
        body: provisioningEnvelopeSchema,
        response: { 204: noContent, 400: errorSchema, 401: errorSchema, 404: errorSchema, 413: errorSchema, 429: rateLimitedSchema },
      },
    },
    async (request, reply) => {
      const { ephemeralPublicKey, nonce, ciphertext } = request.body
      // Re-serialised from the validated fields in the contract's order, so the
      // socket receives exactly the envelope the phone sent and nothing else.
      const delivered = deps.provisioning.deliver(request.params.address, JSON.stringify({ ephemeralPublicKey, nonce, ciphertext }))
      if (!delivered) {
        return sendError(request, reply, 404, 'PROVISIONING_ADDRESS_NOT_FOUND', 'no provisioning socket waits at that address')
      }
      return reply.status(204).send()
    },
  )
}
