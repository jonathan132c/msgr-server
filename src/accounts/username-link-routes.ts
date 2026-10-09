import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { SlidingWindowLimiter } from '../auth/sliding-window.js'
import { API_PREFIX, clientIp, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import { MAX_USERNAME_CIPHERTEXT_BYTES } from './username-link-store.js'
import type { UsernameLinkStore } from './username-link-store.js'

/** The resolve path segment: lowercase hex of the 16 random link-id bytes, as POST returns it (MSGR-2.4-SERVER). */
export const LINK_ID_PATTERN = '^[0-9a-f]{32}$'

/** Unpadded base64url, the encoding usernameCiphertext travels in both ways. */
const BASE64URL_PATTERN = '^[A-Za-z0-9_-]+$'

/** What the owner routes (mint and revoke) need from the composition root. */
export interface UsernameLinkOwnerDeps {
  readonly links: UsernameLinkStore
}

/** What the unauthenticated resolve route needs from the composition root. */
export interface UsernameLinkResolveDeps {
  readonly links: UsernameLinkStore
  /** Resolutions per client IP in any rolling minute: config.usernameLinkResolvePerMin (USERNAME_LINK_RESOLVE_PER_MIN). */
  readonly resolvePerMin: number
  /** Milliseconds clock for the resolve limiter; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

const LINK_PATH = `${API_PREFIX}/accounts/username/link`

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

/** One reply for a never-minted, replaced or revoked id, so resolve is no oracle for which. */
const LINK_NOT_FOUND_MESSAGE = 'no username link with that id'

/**
 * Strict base64url decode: anything that does not round-trip (stray padding
 * bits, a dangling char) is refused rather than silently truncated, so the
 * bytes stored are exactly the bytes a resolver will get back.
 */
function decodeCiphertext(encoded: string): Buffer | undefined {
  const bytes = Buffer.from(encoded, 'base64url')
  if (bytes.length === 0 || bytes.length > MAX_USERNAME_CIPHERTEXT_BYTES) return undefined
  return bytes.toString('base64url') === encoded ? bytes : undefined
}

/**
 * The owner's username-link routes (MSGR-2.4): POST /v1/accounts/username/link
 * {usernameCiphertext} mints a fresh random link id (replacing the previous
 * one) and DELETE /v1/accounts/username/link revokes it. Register them only
 * inside the scope that installs device auth and the rate limiter (buildApp
 * does). The ciphertext is opaque to the server and no error echoes it.
 */
export function registerUsernameLinkOwnerRoutes(scope: FastifyInstance, deps: UsernameLinkOwnerDeps): void {
  scope.post<{ Body: { usernameCiphertext: string } }>(
    LINK_PATH,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['usernameCiphertext'],
          // ceil(128 * 4 / 3) = 171 chars of unpadded base64url; the byte bound is the handler's.
          properties: { usernameCiphertext: { type: 'string', pattern: BASE64URL_PATTERN, minLength: 2, maxLength: 171 } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['linkId'],
            properties: { linkId: { type: 'string' } },
          },
          409: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const ciphertext = decodeCiphertext(request.body.usernameCiphertext)
      if (ciphertext === undefined) {
        return sendError(request, reply, 400, 'VALIDATION_FAILED', `usernameCiphertext must be 1-${MAX_USERNAME_CIPHERTEXT_BYTES} bytes of unpadded base64url`)
      }
      const result = await deps.links.setLink(authenticatedDevice(request).aci, ciphertext)
      if (result.kind === 'no-username') return sendError(request, reply, 409, 'USERNAME_NOT_SET', 'confirm a username before creating a link')
      return { linkId: result.linkId }
    },
  )

  scope.delete(
    LINK_PATH,
    {
      schema: {
        querystring: noQuery,
        response: { 204: noContent, ...authedErrors },
      },
    },
    async (request, reply) => {
      await deps.links.deleteLink(authenticatedDevice(request).aci)
      return reply.status(204).send()
    },
  )
}

/**
 * GET /v1/accounts/username/link/:linkId -> {usernameCiphertext} (MSGR-2.4).
 * UNAUTHENTICATED and registered on the root app: whoever holds a shared link
 * or scanned a QR code has no device credential, and the answer is only
 * ciphertext whose key lives in the link's URL fragment, which never reaches
 * the server. Its own per-IP limiter (onRequest, before validation, so
 * malformed probes spend budget too) blunts link-id enumeration. It is a
 * sliding window, NOT TokenBuckets: a bucket refills as it drains, so 30/min
 * would admit about 59 resolutions in one minute; the ticket's "31 from one
 * IP in a minute -> the 31st is 429" needs an exact window.
 */
export function registerUsernameLinkResolveRoute(app: FastifyInstance, deps: UsernameLinkResolveDeps): void {
  // ponytail: in-memory, up to resolvePerMin timestamps per IP for at most MAX_TRACKED_BUCKETS IPs (past that the
  // least-recently admitted IP is evicted, MSGR-11.2-SERVER); a shared store if the relay ever runs more than one process.
  const resolves = new SlidingWindowLimiter(deps.resolvePerMin, deps.now)
  async function resolveLimit(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const result = resolves.take(clientIp(request))
    return result.allowed ? undefined : sendRateLimited(request, reply, result.retryAfter)
  }

  app.get<{ Params: { linkId: string } }>(
    `${LINK_PATH}/:linkId`,
    {
      onRequest: resolveLimit,
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['linkId'],
          properties: { linkId: { type: 'string', pattern: LINK_ID_PATTERN } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['usernameCiphertext'],
            properties: { usernameCiphertext: { type: 'string' } },
          },
          400: errorSchema,
          404: errorSchema,
          429: rateLimitedSchema,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.links.resolve(Buffer.from(request.params.linkId, 'hex'))
      if (result.kind === 'not-found') return sendError(request, reply, 404, 'NOT_FOUND', LINK_NOT_FOUND_MESSAGE)
      return { usernameCiphertext: result.usernameCiphertext.toString('base64url') }
    },
  )
}
