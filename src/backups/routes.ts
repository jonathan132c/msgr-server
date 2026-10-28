import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE } from '../auth/device-auth.js'
import type { RateLimitHooks } from '../auth/rate-limit.js'
import {
  BACKUP_ARCHIVE_MAX_BYTES,
  BACKUP_FREE_ARCHIVE_MAX_BYTES,
  BACKUP_MEDIA_MAX_BYTES,
  ObjectStoreUnavailableError,
} from '../profiles/object-store.js'
import type { ObjectStore } from '../profiles/object-store.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError } from '../server/http.js'
import {
  BACKUP_UPLOAD_URL_TTL_SECONDS,
  backupArchiveObjectKey,
  backupMediaObjectKey,
} from './backup-store.js'
import type { BackupRecord, BackupStore, BackupTier } from './backup-store.js'
import {
  BACKUP_ID_HEADER,
  BACKUP_PUBLIC_KEY_BYTES,
  BACKUP_SIGNATURE_HEADER,
  BACKUP_TIMESTAMP_HEADER,
  BACKUP_TIMESTAMP_SKEW_MS,
  canonicalString,
  decodeExactBase64,
  isBackupPublicKey,
  parseBackupId,
  verifyBackupSignature,
} from './signature.js'
import type { SubscriptionProvider } from './subscriptions.js'

/** How long a backup archive or media download URL is valid: 10 minutes, as an attachment's (ticket MSGR-9.1-SERVER). */
export const BACKUP_DOWNLOAD_URL_TTL_SECONDS = 600

/** Largest JSON body a backup route accepts: 16 KiB, room for a store receipt on PUT /v1/backups/tier (ticket MSGR-9.1-SERVER). */
export const BACKUP_BODY_LIMIT_BYTES = 16_384

/** An XEdDSA signature's length in bytes (ticket MSGR-9.1-SERVER contract). */
const SIGNATURE_BYTES = 64

/** A media object's client-chosen name: url-safe, at most 64 characters (ticket MSGR-9.1-SERVER; clients send the attachmentId). */
const MEDIA_ID_PATTERN = '^[A-Za-z0-9_-]{1,64}$'

// The wire facts contracts/msgr-1-12-server.yaml publishes (MSGR-1.12-SERVER). The schemas below are
// built from these; src/backups/backup-contract.test.ts pins the lane-parsed contract to them.
/** PUT /v1/backups/auth body fields (MSGR-9.1); required and never null. */
export const BACKUP_AUTH_REQUEST_FIELDS = ['publicKey'] as const
/** The headers every signed backup route requires (MSGR-9.1), in signature.ts spelling; DELETE /v1/backups has nothing else. */
export const BACKUP_SIGNED_HEADER_FIELDS = [BACKUP_ID_HEADER, BACKUP_TIMESTAMP_HEADER, BACKUP_SIGNATURE_HEADER] as const
/** POST /v1/backups/upload-url body fields (MSGR-9.1); required and never null. */
export const BACKUP_UPLOAD_URL_REQUEST_FIELDS = ['contentLength'] as const
/** Both upload-url routes' 200 body fields in schema order (MSGR-9.1), all required and never null. */
export const BACKUP_UPLOAD_URL_RESPONSE_FIELDS = ['uploadUrl', 'uploadHeaders'] as const
/** The uploadHeaders keys (MSGR-9.1): exactly the lowercase content-length every ObjectStore.signedUploadUrl signs. */
export const BACKUP_UPLOAD_HEADERS_REQUIRED = ['content-length'] as const
/** POST /v1/backups/media/upload-url body fields (MSGR-9.1); required and never null. */
export const BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS = ['mediaId', 'contentLength'] as const
/** GET /v1/backups/media/:mediaId/download-url 200 body fields (MSGR-9.1), required and never null. */
export const BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS = ['downloadUrl'] as const
/** GET /v1/backups/info 200 body fields in schema order (MSGR-9.1); none is ever null. */
export const BACKUP_INFO_RESPONSE_FIELDS = ['tier', 'createdAt', 'lastUsedAt', 'archiveBytes', 'archiveUpdatedAt', 'archiveDownloadUrl', 'mediaCount', 'mediaBytes'] as const
/** The always-present info fields (MSGR-9.1); the archive* ones are omitted, not null, before the first archive upload URL. */
export const BACKUP_INFO_RESPONSE_REQUIRED = ['tier', 'createdAt', 'lastUsedAt', 'mediaCount', 'mediaBytes'] as const
/** PUT /v1/backups/tier body fields (MSGR-9.1); receipt is optional and never null. */
export const BACKUP_TIER_REQUEST_FIELDS = ['tier', 'receipt'] as const
/** The required PUT /v1/backups/tier body fields (MSGR-9.1). */
export const BACKUP_TIER_REQUEST_REQUIRED = ['tier'] as const
/** A tier's exact, case-sensitive wire spellings (MSGR-9.1), the BackupTier values. */
export const BACKUP_TIER_VALUES = ['free', 'paid'] as const satisfies readonly BackupTier[]

const tierSchema = { type: 'string', enum: [...BACKUP_TIER_VALUES] } as const

/** What the backup routes need from the composition root. */
export interface BackupRouteDeps {
  readonly backups: Pick<BackupStore, 'register' | 'lookup' | 'touch' | 'setArchive' | 'setTier' | 'issueMedia' | 'mediaExists' | 'info' | 'deleteBackup'>
  readonly objects: ObjectStore
  readonly subscriptions: SubscriptionProvider
  /** The app-wide per-IP limiter (onRequest); none in a unit harness. */
  readonly rateLimit?: RateLimitHooks['perIp']
  /** Milliseconds clock for the timestamp window; Date.now when absent. Tests inject a fake. */
  readonly now?: () => number
}

const EMPTY_BODY = Buffer.alloc(0)

const noContent = { type: 'null' } as const

const signedHeaders = {
  type: 'object',
  required: [...BACKUP_SIGNED_HEADER_FIELDS],
  properties: Object.fromEntries(BACKUP_SIGNED_HEADER_FIELDS.map((name) => [name, { type: 'string' }])),
} as const

const signedErrors = { 400: errorSchema, 401: errorSchema, 404: errorSchema, 429: rateLimitedSchema }

const uploadResponse = {
  type: 'object',
  additionalProperties: false,
  required: [...BACKUP_UPLOAD_URL_RESPONSE_FIELDS],
  properties: {
    uploadUrl: { type: 'string' },
    uploadHeaders: {
      type: 'object',
      additionalProperties: false,
      required: [...BACKUP_UPLOAD_HEADERS_REQUIRED],
      properties: Object.fromEntries(BACKUP_UPLOAD_HEADERS_REQUIRED.map((name) => [name, { type: 'string' }])),
    },
  },
} as const

/** One header's value, when sent exactly once. */
function singleHeader(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name]
  return typeof value === 'string' ? value : undefined
}

function unauthorized(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 401, UNAUTHORIZED_CODE, UNAUTHORIZED_MESSAGE)
}

function noSuchBackup(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 404, 'NOT_FOUND', 'no such backup')
}

function storeUnavailable(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 503, 'UNAVAILABLE', 'backup storage is not configured')
}

/** The largest archive `tier` may upload (ticket MSGR-9.1-SERVER: 100 MiB free, 5 GiB paid). */
export function archiveCap(tier: BackupTier): number {
  return tier === 'paid' ? BACKUP_ARCHIVE_MAX_BYTES : BACKUP_FREE_ARCHIVE_MAX_BYTES
}

/**
 * The secure-backup routes (MSGR-9.1-SERVER), in their own encapsulated scope
 * on the ROOT app, outside device auth: a backup belongs to a recovery key,
 * not an account, so a wiped phone can restore before it registers.
 *
 *   PUT    /v1/backups/auth                           register the auth public key (unsigned)
 *   POST   /v1/backups/upload-url                     archive upload URL (<= 100 MiB free, <= 5 GiB paid)
 *   POST   /v1/backups/media/upload-url               media upload URL (paid tier only)
 *   GET    /v1/backups/media/:mediaId/download-url    media download URL
 *   GET    /v1/backups/info                           tier, byte counts, timestamps, archive download URL
 *   PUT    /v1/backups/tier                           tier, as the subscription provider grants it
 *   DELETE /v1/backups                                delete now, unrecoverably
 *
 * Every route but PUT /v1/backups/auth is signed (src/backups/signature.ts).
 * Any signature failure (missing or malformed header, timestamp more than 5
 * minutes off, wrong key, a body or path other than the signed one) answers
 * the one fixed 401 device auth uses, so a caller learns nothing about which
 * part failed. The one exception is a well-formed, fresh request naming a
 * backupId with no live backup: that is 404, so GET /v1/backups/info after
 * DELETE /v1/backups (or past the 180-day expiry) reads as gone. That reveals
 * only whether a 128-bit id derived from someone's recovery key exists, which
 * nobody without the recovery key can name.
 *
 * Replay: no nonce is kept, so a captured request replays within the 5-minute
 * window. TLS at the edge makes capture impractical, and every signed route is
 * idempotent or harmless when repeated.
 */
export function registerBackupRoutes(app: FastifyInstance, deps: BackupRouteDeps): void {
  const now = deps.now ?? Date.now
  // Per request: the exact body bytes the signature covers, and the verified backup.
  const rawBodies = new WeakMap<FastifyRequest, Buffer>()
  const verified = new WeakMap<FastifyRequest, BackupRecord>()

  function signedBackup(request: FastifyRequest): BackupRecord {
    const backup = verified.get(request)
    // Only reachable if a signed route lost its preValidation hook: fail closed.
    if (backup === undefined) throw new Error('backup route ran without signature verification')
    return backup
  }

  async function verifySignature(request: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> {
    const backupId = parseBackupId(singleHeader(request, BACKUP_ID_HEADER))
    const timestamp = singleHeader(request, BACKUP_TIMESTAMP_HEADER)
    const signature = decodeExactBase64(singleHeader(request, BACKUP_SIGNATURE_HEADER), SIGNATURE_BYTES)
    if (backupId === undefined || signature === undefined || timestamp === undefined || !/^\d{1,15}$/.test(timestamp)) {
      return unauthorized(request, reply)
    }
    if (Math.abs(now() - Number(timestamp)) > BACKUP_TIMESTAMP_SKEW_MS) return unauthorized(request, reply)
    const backup = await deps.backups.lookup(backupId)
    if (backup === undefined) return noSuchBackup(request, reply)
    // request.raw.url is the path and query exactly as the client sent them
    // (the edge proxy passes the URI through unchanged), which is what it signed.
    const message = canonicalString(request.method, request.raw.url ?? request.url, timestamp, rawBodies.get(request) ?? EMPTY_BODY)
    if (!verifyBackupSignature(backup.publicKey, message, signature)) return unauthorized(request, reply)
    await deps.backups.touch(backupId)
    verified.set(request, backup)
    return undefined
  }

  void app.register(async (scope) => {
    if (deps.rateLimit !== undefined) scope.addHook('onRequest', deps.rateLimit)

    // The signature covers the body's exact bytes, so this scope keeps them:
    // its own JSON parser reads the body as a Buffer, records it, then parses.
    // Scoped, so every other route keeps fastify's default parser. An empty
    // body (a DELETE sent with a JSON content-type) is no body, hashed as empty.
    scope.removeContentTypeParser('application/json')
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: BACKUP_BODY_LIMIT_BYTES }, (request, body, done) => {
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
      rawBodies.set(request, raw)
      if (raw.length === 0) {
        done(null, undefined)
        return
      }
      try {
        done(null, JSON.parse(raw.toString('utf8')))
      } catch {
        done(Object.assign(new Error('body is not valid JSON'), { statusCode: 400, code: 'BAD_REQUEST' }), undefined)
      }
    })

    scope.put<{ Body: { publicKey: string } }>(
      `${API_PREFIX}/backups/auth`,
      {
        schema: {
          querystring: noQuery,
          headers: { type: 'object', required: [BACKUP_ID_HEADER], properties: { [BACKUP_ID_HEADER]: { type: 'string' } } },
          body: {
            type: 'object',
            additionalProperties: false,
            required: [...BACKUP_AUTH_REQUEST_FIELDS],
            // base64 of the 33-byte serialized key: 44 characters, no padding.
            properties: { publicKey: { type: 'string', minLength: 1, maxLength: 64 } },
          },
          response: { 204: noContent, 400: errorSchema, 409: errorSchema, 429: rateLimitedSchema },
        },
      },
      async (request, reply) => {
        const backupId = parseBackupId(singleHeader(request, BACKUP_ID_HEADER))
        if (backupId === undefined) {
          return sendError(request, reply, 400, 'VALIDATION_FAILED', `${BACKUP_ID_HEADER} must be standard base64 of 16 bytes`)
        }
        const publicKey = decodeExactBase64(request.body.publicKey, BACKUP_PUBLIC_KEY_BYTES)
        if (publicKey === undefined || !isBackupPublicKey(publicKey)) {
          return sendError(request, reply, 400, 'VALIDATION_FAILED', 'publicKey must be standard base64 of a 33-byte key starting 0x05')
        }
        const result = await deps.backups.register(backupId, publicKey)
        if (result === 'conflict') {
          return sendError(request, reply, 409, 'BACKUP_EXISTS', 'a backup with this id is registered under another key')
        }
        return reply.status(204).send()
      },
    )

    scope.post<{ Body: { contentLength: number } }>(
      `${API_PREFIX}/backups/upload-url`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          body: {
            type: 'object',
            additionalProperties: false,
            required: [...BACKUP_UPLOAD_URL_REQUEST_FIELDS],
            // No schema maximum: the cap depends on the tier, and above it the
            // answer is 413, not a 400.
            properties: { contentLength: { type: 'integer', minimum: 1 } },
          },
          response: { 200: uploadResponse, 413: errorSchema, 503: errorSchema, ...signedErrors },
        },
      },
      async (request, reply) => {
        const backup = signedBackup(request)
        const { contentLength } = request.body
        const cap = archiveCap(backup.tier)
        if (contentLength > cap) {
          return sendError(request, reply, 413, 'PAYLOAD_TOO_LARGE', `the ${backup.tier} tier's archive is at most ${cap} bytes`)
        }
        let upload
        try {
          upload = deps.objects.signedUploadUrl(backupArchiveObjectKey(backup.generation), contentLength, BACKUP_UPLOAD_URL_TTL_SECONDS)
        } catch (err) {
          if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
          throw err
        }
        // Recorded before the URL leaves the server, so a deletion queues this key.
        if (!(await deps.backups.setArchive(backup.backupId, contentLength))) return noSuchBackup(request, reply)
        return { uploadUrl: upload.url, uploadHeaders: { 'content-length': upload.headers['content-length'] ?? '' } }
      },
    )

    scope.post<{ Body: { mediaId: string, contentLength: number } }>(
      `${API_PREFIX}/backups/media/upload-url`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          body: {
            type: 'object',
            additionalProperties: false,
            required: [...BACKUP_MEDIA_UPLOAD_URL_REQUEST_FIELDS],
            properties: {
              mediaId: { type: 'string', pattern: MEDIA_ID_PATTERN },
              contentLength: { type: 'integer', minimum: 1 },
            },
          },
          response: { 200: uploadResponse, 403: errorSchema, 413: errorSchema, 503: errorSchema, ...signedErrors },
        },
      },
      async (request, reply) => {
        const backup = signedBackup(request)
        const { mediaId, contentLength } = request.body
        if (backup.tier !== 'paid') return sendError(request, reply, 403, 'PAID_TIER_REQUIRED', 'media backup needs the paid tier')
        if (contentLength > BACKUP_MEDIA_MAX_BYTES) {
          return sendError(request, reply, 413, 'PAYLOAD_TOO_LARGE', `a media object is at most ${BACKUP_MEDIA_MAX_BYTES} bytes`)
        }
        let upload
        try {
          upload = deps.objects.signedUploadUrl(backupMediaObjectKey(backup.generation, mediaId), contentLength, BACKUP_UPLOAD_URL_TTL_SECONDS)
        } catch (err) {
          if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
          throw err
        }
        if (!(await deps.backups.issueMedia(backup.backupId, mediaId, contentLength))) return noSuchBackup(request, reply)
        return { uploadUrl: upload.url, uploadHeaders: { 'content-length': upload.headers['content-length'] ?? '' } }
      },
    )

    scope.get<{ Params: { mediaId: string } }>(
      `${API_PREFIX}/backups/media/:mediaId/download-url`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          params: {
            type: 'object',
            additionalProperties: false,
            required: ['mediaId'],
            properties: { mediaId: { type: 'string', pattern: MEDIA_ID_PATTERN } },
          },
          response: {
            200: { type: 'object', additionalProperties: false, required: [...BACKUP_MEDIA_DOWNLOAD_URL_RESPONSE_FIELDS], properties: { downloadUrl: { type: 'string' } } },
            503: errorSchema,
            ...signedErrors,
          },
        },
      },
      async (request, reply) => {
        const backup = signedBackup(request)
        const { mediaId } = request.params
        if (!(await deps.backups.mediaExists(backup.backupId, mediaId))) return sendError(request, reply, 404, 'NOT_FOUND', 'no such media')
        let downloadUrl: string
        try {
          downloadUrl = deps.objects.signedGetUrl(backupMediaObjectKey(backup.generation, mediaId), BACKUP_DOWNLOAD_URL_TTL_SECONDS)
        } catch (err) {
          if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
          throw err
        }
        // The URL's signature is a bearer credential for the object until it expires: no shared cache keeps it.
        reply.header('cache-control', 'no-store')
        return { downloadUrl }
      },
    )

    scope.get(
      `${API_PREFIX}/backups/info`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          response: {
            200: {
              type: 'object',
              additionalProperties: false,
              required: [...BACKUP_INFO_RESPONSE_REQUIRED],
              properties: {
                tier: tierSchema,
                createdAt: { type: 'string' },
                lastUsedAt: { type: 'string' },
                archiveBytes: { type: 'integer' },
                archiveUpdatedAt: { type: 'string' },
                archiveDownloadUrl: { type: 'string' },
                mediaCount: { type: 'integer' },
                mediaBytes: { type: 'integer' },
              },
            },
            503: errorSchema,
            ...signedErrors,
          },
        },
      },
      async (request, reply) => {
        const info = await deps.backups.info(signedBackup(request).backupId)
        if (info === undefined) return noSuchBackup(request, reply)
        let archiveDownloadUrl: string | undefined
        if (info.archiveBytes !== undefined) {
          try {
            archiveDownloadUrl = deps.objects.signedGetUrl(backupArchiveObjectKey(info.generation), BACKUP_DOWNLOAD_URL_TTL_SECONDS)
          } catch (err) {
            if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
            throw err
          }
        }
        reply.header('cache-control', 'no-store')
        return {
          tier: info.tier,
          createdAt: info.createdAt.toISOString(),
          lastUsedAt: info.lastUsedAt.toISOString(),
          ...(info.archiveBytes === undefined ? {} : { archiveBytes: info.archiveBytes }),
          ...(info.archiveUpdatedAt === undefined ? {} : { archiveUpdatedAt: info.archiveUpdatedAt.toISOString() }),
          ...(archiveDownloadUrl === undefined ? {} : { archiveDownloadUrl }),
          mediaCount: info.mediaCount,
          mediaBytes: info.mediaBytes,
        }
      },
    )

    scope.put<{ Body: { tier: BackupTier, receipt?: string } }>(
      `${API_PREFIX}/backups/tier`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          body: {
            type: 'object',
            additionalProperties: false,
            required: [...BACKUP_TIER_REQUEST_REQUIRED],
            properties: {
              tier: tierSchema,
              receipt: { type: 'string', minLength: 1, maxLength: 8192 },
            },
          },
          response: {
            200: { type: 'object', additionalProperties: false, required: ['tier'], properties: { tier: tierSchema } },
            403: errorSchema,
            ...signedErrors,
          },
        },
      },
      async (request, reply) => {
        const backup = signedBackup(request)
        const entitlement = await deps.subscriptions.entitlement(backup.backupId, request.body.tier, request.body.receipt)
        if (entitlement.kind === 'denied') return sendError(request, reply, 403, 'NOT_ENTITLED', 'no entitlement to that tier')
        if (!(await deps.backups.setTier(backup.backupId, entitlement.tier))) return noSuchBackup(request, reply)
        return { tier: entitlement.tier }
      },
    )

    scope.delete(
      `${API_PREFIX}/backups`,
      {
        preValidation: verifySignature,
        schema: {
          querystring: noQuery,
          headers: signedHeaders,
          response: { 204: noContent, ...signedErrors },
        },
      },
      async (request, reply) => {
        const keys = await deps.backups.deleteBackup(signedBackup(request).backupId)
        if (keys === undefined) return noSuchBackup(request, reply)
        // Immediate and unrecoverable (ticket MSGR-9.1-SERVER). Object deletes
        // cannot join the transaction, so they follow its commit; one that fails
        // is logged, and the backup_deletions row queued in that transaction
        // retries it from the sweep.
        for (const key of keys) {
          try {
            await deps.objects.deleteObject(key)
          } catch (err) {
            request.log.warn({ objectKey: key, err: err instanceof Error ? err.message : String(err) }, 'backup object delete failed')
          }
        }
        return reply.status(204).send()
      },
    )
  })
}
