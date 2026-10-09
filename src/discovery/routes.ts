import type { FastifyInstance } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { DailyBudgets } from '../auth/daily-budget.js'
import { SlidingWindowLimiter } from '../auth/sliding-window.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendRateLimited } from '../server/http.js'
import type { DiscoveryStore } from './discovery-store.js'

/** Most number hashes one POST /v1/discovery/numbers may carry (ticket MSGR-2.3-SERVER: "up to 1,000"). */
export const MAX_DISCOVERY_HASHES = 1000

/**
 * A number_hash on the wire: standard padded base64 of the 32-byte
 * HMAC-SHA256 (the MSGR wire contract: "Binary values are base64"). The last
 * character is pinned to the canonical ones, so a hash has exactly one
 * spelling and a match echoes back the string the client sent.
 */
export const NUMBER_HASH_BASE64_PATTERN = '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$'

/** What the discovery routes need from the composition root. */
export interface DiscoveryRouteDeps {
  readonly discovery: DiscoveryStore
  /** Lookups per account per sliding minute: config.discoveryLookupsPerMin (DISCOVERY_LOOKUPS_PER_MIN). */
  readonly lookupsPerMin: number
  /** Hashes per account per UTC day: config.discoveryHashesPerDay (DISCOVERY_HASHES_PER_DAY). */
  readonly hashesPerDay: number
  /** config.numberHashPepper: the HMAC key clients need to compute the hashes they look up. */
  readonly numberHashPepper: string
  /** Milliseconds clock for both limiters; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const base64Hash = { type: 'string', pattern: NUMBER_HASH_BASE64_PATTERN } as const

/**
 * The contact-discovery routes (MSGR-2.3-SERVER): GET /v1/discovery/pepper and
 * POST /v1/discovery/numbers. Register them only inside the scope that
 * installs device auth and the rate limiter (buildApp does). This is hashed
 * lookup, not private contact discovery: anyone holding the pepper can
 * reverse a number_hash by enumerating E.164 numbers, and the relay sees each
 * query while answering it — docs/discovery.md states that ceiling. What the
 * routes do guarantee: an opted-out account never matches, nothing about a
 * query is stored, and the handler logs counts only — never a hash, an aci
 * or the pepper.
 */
export function registerDiscoveryRoutes(scope: FastifyInstance, deps: DiscoveryRouteDeps): void {
  // Base64 of the pepper's UTF-8 bytes: exactly the key createHmac uses in numberHash().
  const pepper = Buffer.from(deps.numberHashPepper, 'utf8').toString('base64')

  scope.get(
    `${API_PREFIX}/discovery/pepper`,
    {
      schema: {
        querystring: noQuery,
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['pepper'],
            properties: { pepper: { type: 'string', minLength: 1 } },
          },
          ...authedErrors,
        },
      },
    },
    async (_request, reply) => {
      // Behind device auth only; no shared cache should keep a copy.
      reply.header('cache-control', 'no-store')
      return { pepper }
    },
  )

  // Both keyed per calling ACCOUNT, not per device: a linked device must not double the budget.
  // evictLiveKeys false: a per-account cap must not drop a live window under load (MSGR-11.2-SERVER).
  const perMinute = new SlidingWindowLimiter(deps.lookupsPerMin, deps.now, undefined, { evictLiveKeys: false })
  const perDay = new DailyBudgets(deps.hashesPerDay, deps.now)

  scope.post<{ Body: { hashes: string[] } }>(
    `${API_PREFIX}/discovery/numbers`,
    {
      // Route-level preHandlers run after the scope's, so device auth has set
      // request.device; and after validation, so a 400 (e.g. 1,001 hashes)
      // spends neither budget. The minute check goes first: a request it
      // refuses must not spend hashes from the day.
      preHandler: async (request, reply) => {
        const aci = authenticatedDevice(request).aci
        const minute = perMinute.take(aci)
        if (!minute.allowed) return sendRateLimited(request, reply, minute.retryAfter)
        const day = perDay.take(aci, request.body.hashes.length)
        return day.allowed ? undefined : sendRateLimited(request, reply, day.retryAfter)
      },
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['hashes'],
          properties: {
            hashes: { type: 'array', minItems: 1, maxItems: MAX_DISCOVERY_HASHES, items: base64Hash },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['matches'],
            properties: {
              matches: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['numberHash', 'aci'],
                  properties: { numberHash: base64Hash, aci: { type: 'string' } },
                },
              },
            },
          },
          ...authedErrors,
        },
      },
    },
    async (request) => {
      const { hashes } = request.body
      const matches = await deps.discovery.lookupDiscoverable(hashes.map((hash) => Buffer.from(hash, 'base64')))
      // Counts only: a hash or an aci here would turn the log into the address-book record the store refuses to keep.
      request.log.info({ requested: hashes.length, matched: matches.length }, 'discovery lookup')
      return { matches: matches.map((match) => ({ numberHash: match.numberHash.toString('base64'), aci: match.aci })) }
    },
  )
}
