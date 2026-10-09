import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { ACI_PATTERN } from '../messages/routes.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import { MAX_BLOCKS } from './block-store.js'
import type { BlockStore } from './block-store.js'

/** What the block routes need from the composition root. */
export interface BlockRouteDeps {
  readonly blocks: BlockStore
}

const BLOCKS_PATH = `${API_PREFIX}/accounts/blocks`

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

// Fastify's info-level access lines ('incoming request' / 'request completed')
// carry the URL, and on these two routes the URL is the blocked aci. warn keeps
// every failure line (5xx are logged at error) and drops only those two.
const TARGET_IN_URL_LOG_LEVEL = 'warn'

const aciParams = {
  type: 'object',
  additionalProperties: false,
  required: ['aci'],
  properties: { aci: { type: 'string', pattern: ACI_PATTERN } },
} as const

/**
 * The block list (MSGR-2.5): PUT /v1/accounts/blocks/:aci blocks an aci, DELETE
 * unblocks it (both 204 and idempotent), and GET /v1/accounts/blocks returns
 * {blocks: [aci, ...]} (lowercase, oldest block first) so a newly linked device
 * can sync the list. The wire contract names only the paths; the GET body's
 * `blocks` field is this ticket's choice, and the Android/iOS block-sync
 * tickets code against it.
 *
 * The blocker is always the authenticated account, never a body field. A
 * well-formed aci with no account is accepted like any other, so the routes
 * are no account-existence oracle. The target aci is never logged: who blocks
 * whom is social-graph metadata, so PUT and DELETE also log no access line.
 * Register them only inside the scope that
 * installs device auth and the rate limiter (buildApp does).
 */
export function registerBlockRoutes(scope: FastifyInstance, deps: BlockRouteDeps): void {
  scope.put<{ Params: { aci: string } }>(
    `${BLOCKS_PATH}/:aci`,
    {
      logLevel: TARGET_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: aciParams,
        response: { 204: noContent, 409: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      const target = request.params.aci.toLowerCase()
      if (target === device.aci) return sendError(request, reply, 400, 'VALIDATION_FAILED', 'cannot block your own account')
      const result = await deps.blocks.block(device.aci, target)
      switch (result.kind) {
        case 'limit-reached':
          return sendError(request, reply, 409, 'BLOCK_LIMIT_REACHED', `at most ${MAX_BLOCKS} blocks per account`)
        case 'blocked':
          return reply.status(204).send()
      }
    },
  )

  scope.delete<{ Params: { aci: string } }>(
    `${BLOCKS_PATH}/:aci`,
    {
      logLevel: TARGET_IN_URL_LOG_LEVEL,
      schema: {
        querystring: noQuery,
        params: aciParams,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      await deps.blocks.unblock(device.aci, request.params.aci.toLowerCase())
      return reply.status(204).send()
    },
  )

  scope.get(
    BLOCKS_PATH,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['blocks'],
            properties: { blocks: { type: 'array', maxItems: MAX_BLOCKS, items: { type: 'string' } } },
          },
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const device = authenticatedDevice(request)
      return reply.status(200).send({ blocks: await deps.blocks.list(device.aci) })
    },
  )
}
