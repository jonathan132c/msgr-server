import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema } from '../server/http.js'
import type { AccountStore } from './account-store.js'

/** What the account routes need from the composition root. */
export interface AccountRouteDeps {
  readonly accounts: AccountStore
}

/** registrationLock.pin / the lock PIN: 4-8 digits from the clients, bounded loosely here so Argon2id input stays small. */
export const pinSchema = { type: 'string', minLength: 4, maxLength: 64 } as const

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

/**
 * The authenticated account routes (MSGR-1.4): PUT and DELETE
 * /v1/accounts/registration-lock. Register them only inside the scope that
 * installs device auth and the rate limiter (buildApp does).
 */
export function registerAccountRoutes(scope: FastifyInstance, deps: AccountRouteDeps): void {
  scope.put<{ Body: { pin: string } }>(
    `${API_PREFIX}/accounts/registration-lock`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['pin'],
          properties: { pin: pinSchema },
        },
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      await deps.accounts.setLock(authenticatedDevice(request).aci, request.body.pin)
      return reply.status(204).send()
    },
  )

  scope.delete(
    `${API_PREFIX}/accounts/registration-lock`,
    {
      schema: {
        querystring: noQuery,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      await deps.accounts.clearLock(authenticatedDevice(request).aci)
      return reply.status(204).send()
    },
  )
}
