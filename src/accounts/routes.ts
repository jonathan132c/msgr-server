import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { CLOSE_ACCOUNT_DELETED } from '../delivery/websocket.js'
import type { ConnectionRegistry } from '../delivery/websocket.js'
import { deleteReplacedAvatar } from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { PRIMARY_DEVICE_ID } from './account-store.js'
import type { AccountStore } from './account-store.js'

/** What the account routes need from the composition root. */
export interface AccountRouteDeps {
  readonly accounts: Pick<AccountStore, 'setLock' | 'clearLock' | 'setDiscoverability' | 'deleteAccount'>
  /** The live delivery sockets (MSGR-1.7); account deletion closes the account's sockets through it. */
  readonly connections: Pick<ConnectionRegistry, 'closeAccount'>
  /** The avatar object store (MSGR-2.2-SERVER); account deletion removes the profile's avatar and unclaimed upload objects through it. */
  readonly objects: Pick<ObjectStore, 'deleteObject'>
}

/** registrationLock.pin / the lock PIN: 4-8 digits from the clients, bounded loosely here so Argon2id input stays small. */
export const pinSchema = { type: 'string', minLength: 4, maxLength: 64 } as const

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

/**
 * The authenticated account routes: PUT and DELETE
 * /v1/accounts/registration-lock (MSGR-1.4), PUT /v1/accounts/discoverability
 * (MSGR-2.3-SERVER) and DELETE /v1/accounts/me (MSGR-2.10). Register them only
 * inside the scope that installs device auth and the rate limiter (buildApp does).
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

  // Primary device only: a linked device must not be able to erase the account
  // it was linked to. The 403 answers before any write.
  scope.delete(
    `${API_PREFIX}/accounts/me`,
    {
      schema: {
        querystring: noQuery,
        response: { 204: noContent, ...authedErrors, 403: errorSchema },
      },
    },
    async (request, reply) => {
      const { aci, deviceId } = authenticatedDevice(request)
      if (deviceId !== PRIMARY_DEVICE_ID) {
        return sendError(request, reply, 403, 'FORBIDDEN', 'only the primary device can delete the account')
      }
      const result = await deps.accounts.deleteAccount(aci)
      // Only the request that erased the row logs the event: 'not-found' is the
      // loser of a concurrent delete, and logging it would count one erasure twice.
      if (result.kind === 'deleted') {
        // The event and the aci only: the number is never logged, not even hashed.
        request.log.info({ aci }, 'account deleted')
        // After the commit that erased the profile and upload rows, like an
        // avatar replace: the object store cannot join the transaction
        // (deleteReplacedAvatar), and the rows were the only references.
        for (const key of result.avatarKeys) await deleteReplacedAvatar(deps.objects, key, request.log)
      }
      // 204 first, then the sockets: closing them before the response is
      // flushed could let the caller see its socket drop before the 204 arrives.
      // 'close', not 'finish': it follows 'finish' and also fires when the caller
      // hangs up early, and the account is gone either way.
      reply.raw.once('close', () => {
        deps.connections.closeAccount(aci, CLOSE_ACCOUNT_DELETED, 'account deleted')
      })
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
