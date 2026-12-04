import type { FastifyInstance } from 'fastify'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema } from '../server/http.js'

/** What the client config route needs from the composition root: config values only, never a store. */
export interface ClientConfigRouteDeps {
  /** MSGR_MEDIA_HD_DEFAULT: the camera HD toggle's default for every client. */
  readonly hdDefault: boolean
}

/** GET /v1/config 200 body: exactly {media: {hdDefault}} (MSGR-31.1-SERVER). */
export const clientConfigSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['media'],
  properties: {
    media: {
      type: 'object',
      additionalProperties: false,
      required: ['hdDefault'],
      properties: { hdDefault: { type: 'boolean' } },
    },
  },
} as const

/**
 * GET /v1/config (MSGR-31.1-SERVER): operator-set client defaults, so a default
 * can change without an app release. It reads only boot-time config: no
 * database query, nothing about the caller, and no log line beyond the request
 * log. no-store, so a client always sees the current value on its next fetch.
 * Register it only inside the scope that installs device auth and the rate
 * limiter (buildApp does).
 */
export function registerClientConfigRoutes(scope: FastifyInstance, deps: ClientConfigRouteDeps): void {
  const body = { media: { hdDefault: deps.hdDefault } }
  scope.get(
    `${API_PREFIX}/config`,
    {
      schema: {
        querystring: noQuery,
        response: { 200: clientConfigSchema, 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema },
      },
    },
    async (_request, reply) => {
      reply.header('cache-control', 'no-store')
      return reply.status(200).send(body)
    },
  )
}
