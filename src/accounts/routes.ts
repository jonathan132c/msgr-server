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
 * The authenticated account routes: PUT and DELETE
 * /v1/accounts/registration-lock (MSGR-1.4) and PUT
 * /v1/accounts/discoverability (MSGR-2.3-SERVER). Register them only inside
 * the scope that installs device auth and the rate limiter (buildApp does).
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

  scope.put<{ Body: { byNumber: boolean } }>(
    `${API_PREFIX}/accounts/discoverability`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['byNumber'],
          // coerceTypes is off (app.ts), so "false" or 0 is a 400, never a silent opt-in.
          properties: { byNumber: { type: 'boolean' } },
        },
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      await deps.accounts.setDiscoverability(authenticatedDevice(request).aci, request.body.byNumber)
      return reply.status(204).send()
    },
  )
}
