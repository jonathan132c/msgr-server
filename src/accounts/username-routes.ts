import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { TokenBuckets } from '../auth/rate-limit.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import { checkNickname } from './reserved-nicknames.js'
import type { UsernameStore } from './username-store.js'

/**
 * The lookup path segment: lowercase hex of SHA-256 over the canonical
 * username ("rowan.42"), exactly what MSGR-3.9's UsernameClient.resolve sends.
 */
export const USERNAME_HASH_PATTERN = '^[0-9a-f]{64}$'

/** What the username routes need from the composition root. */
export interface UsernameRouteDeps {
  readonly usernames: UsernameStore
  /** Username lookups per caller per minute: config.usernameLookupPerMin (USERNAME_LOOKUP_PER_MIN). */
  readonly lookupPerMin: number
  /** Milliseconds clock for the lookup limiter; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

/** One reply for an unknown, expired or foreign token, so confirm is no oracle for which. */
const RESERVATION_EXPIRED_MESSAGE = 'reservation expired or unknown; reserve again'

/**
 * The username routes (MSGR-2.1): PUT /v1/accounts/username/reserve,
 * PUT /v1/accounts/username/confirm, DELETE /v1/accounts/username and
 * GET /v1/accounts/username/:usernameHash. Register them only inside the
 * scope that installs device auth and the rate limiter (buildApp does); the
 * lookup adds its own per-caller limiter on top, to blunt enumeration.
 *
 * Nickname rules live in the handler, not the body schema: a schema failure
 * is always 400 VALIDATION_FAILED, and the ticket requires 422. No error
 * message ever echoes a submitted nickname or token.
 */
export function registerUsernameRoutes(scope: FastifyInstance, deps: UsernameRouteDeps): void {
  scope.put<{ Body: { nickname: string } }>(
    `${API_PREFIX}/accounts/username/reserve`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['nickname'],
          // Loose bound only: the 3-32 rule is the handler's 422; this just keeps a hostile body small.
          properties: { nickname: { type: 'string', maxLength: 128 } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['username', 'reservationToken'],
            properties: { username: { type: 'string' }, reservationToken: { type: 'string' } },
          },
          409: errorSchema,
          422: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const check = checkNickname(request.body.nickname)
      if (check.kind === 'invalid') {
        return sendError(request, reply, 422, 'INVALID_NICKNAME', 'nickname must be 3-32 of a-z, 0-9 or _, not starting with a digit')
      }
      if (check.kind === 'reserved') {
        return sendError(request, reply, 422, 'NICKNAME_RESERVED', 'that nickname is reserved')
      }
      const result = await deps.usernames.reserve(authenticatedDevice(request).aci, check.nickname)
      if (result.kind === 'exhausted') {
        return sendError(request, reply, 409, 'DISCRIMINATORS_EXHAUSTED', 'no discriminator is free for that nickname')
      }
      return { username: result.username, reservationToken: result.reservationToken }
    },
  )

  scope.put<{ Body: { reservationToken: string } }>(
    `${API_PREFIX}/accounts/username/confirm`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['reservationToken'],
          properties: { reservationToken: { type: 'string', minLength: 1, maxLength: 128 } },
        },
        response: { 204: noContent, 410: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const result = await deps.usernames.confirm(authenticatedDevice(request).aci, request.body.reservationToken)
      if (result.kind === 'expired') return sendError(request, reply, 410, 'RESERVATION_EXPIRED', RESERVATION_EXPIRED_MESSAGE)
      return reply.status(204).send()
    },
  )

  scope.delete(
    `${API_PREFIX}/accounts/username`,
    {
      schema: {
        querystring: noQuery,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      await deps.usernames.deleteUsername(authenticatedDevice(request).aci)
      return reply.status(204).send()
    },
  )

  const lookups = new TokenBuckets(deps.lookupPerMin, deps.now)
  // Keyed per calling ACCOUNT, not per device: a second linked device must not double the budget.
  async function lookupLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const result = lookups.take(authenticatedDevice(request).aci)
    return result.allowed ? undefined : sendRateLimited(request, reply, result.retryAfter)
  }

  scope.get<{ Params: { usernameHash: string } }>(
    `${API_PREFIX}/accounts/username/:usernameHash`,
    {
      // Route-level preHandlers run after the scope's, so device auth has set request.device.
      preHandler: lookupLimit,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['usernameHash'],
          properties: { usernameHash: { type: 'string', pattern: USERNAME_HASH_PATTERN } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['aci'],
            properties: { aci: { type: 'string' } },
          },
          404: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.usernames.lookupByHash(Buffer.from(request.params.usernameHash, 'hex'))
      // One answer for a never-assigned, deleted or changed username.
      if (result.kind === 'not-found') return sendError(request, reply, 404, 'NOT_FOUND', 'no account holds that username')
      return { aci: result.aci }
    },
  )
}
