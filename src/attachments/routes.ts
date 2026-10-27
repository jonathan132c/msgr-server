import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { DailyBudgets } from '../auth/daily-budget.js'
import { SlidingWindowLimiter } from '../auth/sliding-window.js'
import { ATTACHMENT_MAX_BYTES, ObjectStoreUnavailableError } from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import { attachmentObjectKey } from './attachment-store.js'
import type { AttachmentStore } from './attachment-store.js'

/** How long an attachment upload URL is valid (ticket MSGR-5.1-SERVER: "valid 1 hour"). */
export const ATTACHMENT_UPLOAD_URL_TTL_SECONDS = 3600

/** How long an attachment download URL is valid (ticket MSGR-5.1-SERVER: "a 10-minute signed GET URL"). */
export const ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS = 600

/** Upload URLs one account may request per rolling hour (ticket MSGR-5.1-SERVER: "100/hour"). */
export const ATTACHMENT_UPLOADS_PER_HOUR = 100

/** Declared upload bytes one account may spend per UTC day: 1 GiB (ticket MSGR-5.1-SERVER: "1 GiB/day"). */
export const ATTACHMENT_UPLOAD_BYTES_PER_DAY = 1_073_741_824

/** The window ATTACHMENT_UPLOADS_PER_HOUR counts over: one hour in milliseconds (ticket MSGR-5.1-SERVER). */
export const UPLOAD_RATE_WINDOW_MS = 3_600_000

/** What the attachment routes need from the composition root. */
export interface AttachmentRouteDeps {
  readonly attachments: Pick<AttachmentStore, 'issue' | 'exists'>
  readonly objects: ObjectStore
  /** Milliseconds clock for both upload limiters; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

const ID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

// Wire facts the schemas below are built from. contracts/msgr-1-15-server.yaml publishes them, and
// src/attachments/attachment-contract.test.ts pins the lane-parsed contract to these values.
/** POST /v1/attachments/upload-url body fields (MSGR-5.1); every one is required and none may be null. */
export const UPLOAD_URL_REQUEST_FIELDS = ['contentLength'] as const
/** The required POST /v1/attachments/upload-url body fields (MSGR-5.1). */
export const UPLOAD_URL_REQUEST_REQUIRED = ['contentLength'] as const
/** POST /v1/attachments/upload-url 200 body fields in schema order (MSGR-5.1), all required and never null. */
export const UPLOAD_URL_RESPONSE_FIELDS = ['attachmentId', 'uploadUrl', 'uploadHeaders'] as const
/**
 * The headers the presigned PUT must carry, echoed as uploadHeaders (MSGR-5.1): exactly the
 * lowercase content-length every ObjectStore.signedUploadUrl signs. HTTP header names are
 * case-insensitive, but this is the spelling the JSON key and the SigV4 canonical header use.
 */
export const UPLOAD_HEADERS_REQUIRED = ['content-length'] as const
/** GET /v1/attachments/:attachmentId/download-url 200 body fields (MSGR-5.1), all required and never null. */
export const DOWNLOAD_URL_RESPONSE_FIELDS = ['downloadUrl'] as const

const wireString = { type: 'string' } as const

function storeUnavailable(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 503, 'UNAVAILABLE', 'attachment storage is not configured')
}

/**
 * The authenticated attachment routes (MSGR-5.1-SERVER):
 * POST /v1/attachments/upload-url and GET /v1/attachments/:attachmentId/download-url.
 * Register them only inside the scope that installs device auth and the rate
 * limiter (buildApp does). The client encrypts an attachment under a key it
 * sends only inside the E2E message envelope and uploads the ciphertext
 * straight to the object store; the relay mints the URLs and records only
 * (id, size, created_at, uploader_aci).
 */
export function registerAttachmentRoutes(scope: FastifyInstance, deps: AttachmentRouteDeps): void {
  // Both keyed per calling ACCOUNT, not per device: a linked device must not multiply the budget.
  // evictLiveKeys false: a per-account cap must not drop a live window under load (MSGR-11.2-SERVER).
  // A 1-hour window keeps every recent uploader live; past MAX_TRACKED_BUCKETS a new account still costs
  // O(1), since making room stops at the first live key instead of rescanning the map (MSGR-11.6-SERVER).
  const hourly = new SlidingWindowLimiter(ATTACHMENT_UPLOADS_PER_HOUR, deps.now, UPLOAD_RATE_WINDOW_MS, { evictLiveKeys: false })
  const daily = new DailyBudgets(ATTACHMENT_UPLOAD_BYTES_PER_DAY, deps.now)

  scope.post<{ Body: { contentLength: number } }>(
    `${API_PREFIX}/attachments/upload-url`,
    {
      // Route-level preHandlers run after the scope's, so device auth has set
      // request.device; and after validation, so a 400 spends neither budget.
      // The hourly count goes first: a request it refuses must not spend bytes
      // from the day. The day budget counts DECLARED bytes, which the signed
      // content-length makes the most the upload can carry.
      preHandler: async (request, reply) => {
        const aci = authenticatedDevice(request).aci
        const hour = hourly.take(aci)
        if (!hour.allowed) return sendRateLimited(request, reply, hour.retryAfter)
        const day = daily.take(aci, request.body.contentLength)
        return day.allowed ? undefined : sendRateLimited(request, reply, day.retryAfter)
      },
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: [...UPLOAD_URL_REQUEST_REQUIRED],
          // The encrypted attachment's exact size: S3 can only presign a PUT for
          // an exact content-length, which is how the 100 MiB cap gets into the signature.
          properties: { contentLength: { type: 'integer', minimum: 1, maximum: ATTACHMENT_MAX_BYTES } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: [...UPLOAD_URL_RESPONSE_FIELDS],
            properties: {
              attachmentId: wireString,
              uploadUrl: wireString,
              uploadHeaders: {
                type: 'object',
                additionalProperties: false,
                required: [...UPLOAD_HEADERS_REQUIRED],
                properties: Object.fromEntries(UPLOAD_HEADERS_REQUIRED.map((name) => [name, wireString])),
              },
            },
          },
          404: errorSchema,
          503: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const { aci } = authenticatedDevice(request)
      const { contentLength } = request.body
      // Server-minted, never client-chosen: a fresh random id per upload, so no
      // caller can aim an upload at another attachment's object.
      const attachmentId = randomUUID()
      let upload
      try {
        upload = deps.objects.signedUploadUrl(attachmentObjectKey(attachmentId), contentLength, ATTACHMENT_UPLOAD_URL_TTL_SECONDS)
      } catch (err) {
        if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
        throw err
      }
      // Recorded before the URL leaves the server: every object the store can
      // receive has a row, so the expiry sweep reaches it.
      const issued = await deps.attachments.issue(aci, attachmentId, contentLength)
      if (issued.kind === 'not-found') return sendError(request, reply, 404, 'NOT_FOUND', 'account not found')
      return { attachmentId, uploadUrl: upload.url, uploadHeaders: { 'content-length': upload.headers['content-length'] ?? '' } }
    },
  )

  // Any authenticated device may fetch any attachment, like GET /v1/profile/:aci:
  // only ciphertext is served, readable only by a holder of the key the sender
  // put in the message envelope, and the id is 122 random bits nobody can guess.
  scope.get<{ Params: { attachmentId: string } }>(
    `${API_PREFIX}/attachments/:attachmentId/download-url`,
    {
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['attachmentId'],
          properties: { attachmentId: { type: 'string', pattern: ID_PATTERN } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: [...DOWNLOAD_URL_RESPONSE_FIELDS],
            properties: { downloadUrl: wireString },
          },
          404: errorSchema,
          503: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const attachmentId = request.params.attachmentId.toLowerCase()
      // exists() is false past the 45-day expiry even before the sweep removes the row.
      if (!(await deps.attachments.exists(attachmentId))) return sendError(request, reply, 404, 'NOT_FOUND', 'no such attachment')
      let downloadUrl: string
      try {
        downloadUrl = deps.objects.signedGetUrl(attachmentObjectKey(attachmentId), ATTACHMENT_DOWNLOAD_URL_TTL_SECONDS)
      } catch (err) {
        if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
        throw err
      }
      // The URL's signature is a bearer credential for the object until it expires: no shared cache keeps it.
      reply.header('cache-control', 'no-store')
      return { downloadUrl }
    },
  )
}
