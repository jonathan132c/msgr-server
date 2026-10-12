import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import type { TurnCredentialIssuer } from './turn.js'

/** What the calling routes need from the composition root. */
export interface CallingRouteDeps {
  /** The TURN issuer; undefined when TURN_* is unset, and the route then answers 503. */
  readonly turn: TurnCredentialIssuer | undefined
}

/** GET /v1/calling/turn 200 body: exactly the TurnCredential fields. */
export const turnCredentialSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['username', 'password', 'uris', 'ttl'],
  properties: {
    username: { type: 'string' },
    password: { type: 'string' },
    uris: { type: 'array', minItems: 2, items: { type: 'string' } },
    ttl: { type: 'integer' },
  },
} as const

/**
 * GET /v1/calling/turn (MSGR-8.1-SERVER): a TURN credential for the calling
 * device's account, valid for one hour, plus the relay's plain and TLS URIs
 * (a client set to "Always relay calls" uses only the relay candidates these
 * produce). The username names the authenticated aci, never a request field.
 * With TURN unconfigured it answers 503 rather than an empty credential, so
 * the failure is loud. Register it only inside the scope that installs device
 * auth and the rate limiter (buildApp does).
 */
export function registerCallingRoutes(scope: FastifyInstance, deps: CallingRouteDeps): void {
  scope.get(
    `${API_PREFIX}/calling/turn`,
    {
      schema: {
        querystring: noQuery,
        response: { 200: turnCredentialSchema, 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema, 503: errorSchema },
      },
    },
    async (request, reply) => {
      if (deps.turn === undefined) return sendError(request, reply, 503, 'UNAVAILABLE', 'TURN is not configured')
      const device = authenticatedDevice(request)
      // Nothing of the credential is logged: the password is a bearer credential until it expires.
      return reply.status(200).send(deps.turn.issue(device.aci))
    },
  )
}
