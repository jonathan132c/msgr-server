import { randomBytes } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { authenticatedDevice } from '../auth/device-auth.js'
import { API_PREFIX, errorSchema, noQuery, rateLimitedSchema, sendError, sendRateLimited } from '../server/http.js'
import {
  AVATAR_GET_URL_TTL_SECONDS,
  AVATAR_MAX_BYTES,
  AVATAR_UPLOAD_URL_TTL_SECONDS,
  ObjectStoreUnavailableError,
  deleteReplacedAvatar,
} from './object-store.js'
import type { ObjectStore } from './object-store.js'
import { AVATAR_UPLOAD_CLAIM_SECONDS } from './profile-store.js'
import type { ProfileStore } from './profile-store.js'

/** Largest decoded nameCiphertext / aboutCiphertext / flagsCiphertext: 4 KiB (tickets MSGR-2.2-SERVER, MSGR-33.2-SERVER). */
export const PROFILE_CIPHERTEXT_MAX_BYTES = 4096

/** What the profile routes need from the composition root. */
export interface ProfileRouteDeps {
  readonly profiles: Pick<ProfileStore, 'upsertProfile' | 'getProfile' | 'issueAvatarUpload' | 'sweepExpiredAvatarUploads' | 'sweepDueAvatarDeletions'>
  readonly objects: ObjectStore
}

// The aci pattern every route uses; lower-cased before any store call.
const ACI_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

/**
 * avatarKey as the server mints it: avatars/<owner aci, lower-case>/<128
 * random bits, base64url>. The shape check is only the cheap first refusal:
 * PUT /v1/profile also requires the key to be one upload-url issued to the
 * caller and nobody has claimed yet (ProfileStore.upsertProfile), which is
 * what keeps a caller from making the server delete another account's
 * avatar, or store a key whose object nothing tracks.
 */
const AVATAR_KEY_PATTERN = '^avatars/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[A-Za-z0-9_-]{22}$'

// Loose bound so a hostile body cannot carry megabytes; the exact limit is on
// the DECODED length, checked in the handler so the 400 can name the field.
// ceil(4096 / 3) * 4 also admits 4097-4098 decoded bytes, which the handler refuses.
const ciphertextField = {
  type: 'string',
  minLength: 1,
  maxLength: Math.ceil(PROFILE_CIPHERTEXT_MAX_BYTES / 3) * 4,
  pattern: '^[A-Za-z0-9+/]*={0,2}$',
} as const

const authedErrors = { 400: errorSchema, 401: errorSchema, 429: rateLimitedSchema }

const noContent = { type: 'null' } as const

interface ProfileBody {
  nameCiphertext: string
  aboutCiphertext: string
  avatarKey?: string
  flagsCiphertext?: string
}

class ProfileFieldError extends Error {}

/**
 * Decode a base64 ciphertext of 1..PROFILE_CIPHERTEXT_MAX_BYTES bytes.
 * Buffer.from is lenient (it drops stray trailing characters), so the value
 * must also round-trip, padding aside — what was stored is what GET returns.
 */
function decodeCiphertext(value: string, field: string): Buffer {
  const buf = Buffer.from(value, 'base64')
  const canonical = buf.toString('base64').replace(/=+$/, '') === value.replace(/=+$/, '')
  if (!canonical || buf.length === 0 || buf.length > PROFILE_CIPHERTEXT_MAX_BYTES) {
    throw new ProfileFieldError(`${field} must be base64 of 1-${PROFILE_CIPHERTEXT_MAX_BYTES} bytes`)
  }
  return buf
}

/** A fresh avatar object key owned by `aci`. */
export function newAvatarKey(aci: string): string {
  return `avatars/${aci.toLowerCase()}/${randomBytes(16).toString('base64url')}`
}

function avatarNotIssued(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 400, 'VALIDATION_FAILED', 'avatarKey must be an unclaimed key upload-url issued to this account')
}

function storeUnavailable(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendError(request, reply, 503, 'UNAVAILABLE', 'avatar storage is not configured')
}

/**
 * The authenticated profile routes (MSGR-2.2-SERVER): PUT /v1/profile,
 * GET /v1/profile/:aci and POST /v1/profile/avatar/upload-url. Register them
 * only inside the scope that installs device auth and the rate limiter
 * (buildApp does). The server stores and serves ciphertext only; the profile
 * key that opens it is shared client to client and never sent here.
 */
export function registerProfileRoutes(scope: FastifyInstance, deps: ProfileRouteDeps): void {
  scope.put<{ Body: ProfileBody }>(
    `${API_PREFIX}/profile`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['nameCiphertext', 'aboutCiphertext'],
          properties: {
            nameCiphertext: ciphertextField,
            aboutCiphertext: ciphertextField,
            avatarKey: { type: 'string', pattern: AVATAR_KEY_PATTERN },
            // Optional, and an omitted field KEEPS the stored value (unlike avatarKey).
            flagsCiphertext: ciphertextField,
          },
        },
        response: { 204: noContent, 404: errorSchema, ...authedErrors },
      },
    },
    async (request, reply) => {
      const { aci } = authenticatedDevice(request)
      const body = request.body
      let nameCiphertext: Buffer
      let aboutCiphertext: Buffer
      let flagsCiphertext: Buffer | null
      try {
        nameCiphertext = decodeCiphertext(body.nameCiphertext, 'nameCiphertext')
        aboutCiphertext = decodeCiphertext(body.aboutCiphertext, 'aboutCiphertext')
        // Opaque like the others: only length and encoding are checked, never the content.
        flagsCiphertext = body.flagsCiphertext === undefined ? null : decodeCiphertext(body.flagsCiphertext, 'flagsCiphertext')
      } catch (err) {
        if (err instanceof ProfileFieldError) return sendError(request, reply, 400, 'VALIDATION_FAILED', err.message)
        throw err
      }
      const avatarKey = body.avatarKey ?? null
      if (avatarKey !== null && avatarKey.split('/')[1] !== aci.toLowerCase()) return avatarNotIssued(request, reply)
      const result = await deps.profiles.upsertProfile(aci, { nameCiphertext, aboutCiphertext, avatarKey, flagsCiphertext })
      if (result.kind === 'not-found') return sendError(request, reply, 404, 'NOT_FOUND', 'account not found')
      if (result.kind === 'avatar-not-issued') return avatarNotIssued(request, reply)
      // Replacing or removing the avatar removes the old object, after the
      // commit that dropped its last reference. Its upload URL may still be
      // live and re-create it; the commit also recorded a deferred re-delete
      // (avatar_deletions) that the upload-url sweep runs once the URL is dead.
      if (result.previousAvatarKey !== null && result.previousAvatarKey !== avatarKey) {
        await deleteReplacedAvatar(deps.objects, result.previousAvatarKey, request.log)
      }
      return reply.status(204).send()
    },
  )

  // Any authenticated account may fetch any profile, like a prekey bundle:
  // everything served is ciphertext (or a public identity key), readable only
  // by holders of the profile key the owner chose to share.
  scope.get<{ Params: { aci: string } }>(
    `${API_PREFIX}/profile/:aci`,
    {
      schema: {
        querystring: noQuery,
        params: {
          type: 'object',
          additionalProperties: false,
          required: ['aci'],
          properties: { aci: { type: 'string', pattern: `^${ACI_PATTERN}$` } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            // updatedAt is required, not optional: with additionalProperties
            // false the serializer silently drops any field the schema omits,
            // and clients rely on it to see an avatar-only update (MSGR-2.13-SERVER).
            // It is an opaque token compared for equality, not a timestamp (MSGR-11.48-SERVER).
            required: ['nameCiphertext', 'aboutCiphertext', 'identityKey', 'updatedAt'],
            properties: {
              nameCiphertext: { type: 'string' },
              aboutCiphertext: { type: 'string' },
              identityKey: { type: 'string' },
              updatedAt: { type: 'string' },
              avatarUrl: { type: 'string' },
              // Optional: the strict serializer drops any field this schema omits.
              flagsCiphertext: { type: 'string' },
            },
          },
          404: errorSchema,
          503: errorSchema,
          ...authedErrors,
        },
      },
    },
    async (request, reply) => {
      const profile = await deps.profiles.getProfile(request.params.aci.toLowerCase())
      if (profile === undefined) return sendError(request, reply, 404, 'NOT_FOUND', 'no profile for that account')
      let avatarUrl: string | undefined
      if (profile.avatarKey !== null) {
        try {
          avatarUrl = deps.objects.signedGetUrl(profile.avatarKey, AVATAR_GET_URL_TTL_SECONDS)
        } catch (err) {
          if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
          throw err
        }
      }
      return {
        nameCiphertext: profile.nameCiphertext.toString('base64'),
        aboutCiphertext: profile.aboutCiphertext.toString('base64'),
        identityKey: profile.identityKey.toString('base64'),
        // The change signal: avatarUrl is re-signed on every GET, so it cannot
        // tell a client whether the avatar changed; this changes on every write.
        // The random per-write version, never the write time: any authenticated
        // caller can read this, and must not learn when the owner last wrote
        // (MSGR-11.48-SERVER). The wire name stays updatedAt (MSGR-2.13 contract).
        updatedAt: profile.version,
        ...(avatarUrl === undefined ? {} : { avatarUrl }),
        // Present only when a client stored one, never null (MSGR-33.2-SERVER).
        ...(profile.flagsCiphertext === null ? {} : { flagsCiphertext: profile.flagsCiphertext.toString('base64') }),
      }
    },
  )

  scope.post<{ Body: { contentLength: number } }>(
    `${API_PREFIX}/profile/avatar/upload-url`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['contentLength'],
          // The encrypted avatar's exact size: S3 can only presign a PUT for an
          // exact content-length, which is how the 1 MiB cap gets into the signature.
          properties: { contentLength: { type: 'integer', minimum: 1, maximum: AVATAR_MAX_BYTES } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['avatarKey', 'uploadUrl', 'uploadHeaders'],
            properties: {
              avatarKey: { type: 'string' },
              uploadUrl: { type: 'string' },
              uploadHeaders: {
                type: 'object',
                additionalProperties: false,
                required: ['content-length'],
                properties: { 'content-length': { type: 'string' } },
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
      // Issued keys nobody claimed in time: their upload URLs are long dead,
      // so their objects are final and nothing references them. Swept here,
      // before the pending count below, so this account's own expired keys
      // never hold it at the cap.
      for (const key of await deps.profiles.sweepExpiredAvatarUploads()) {
        await deleteReplacedAvatar(deps.objects, key, request.log)
      }
      // Keys replaced, removed or account-deleted while an upload URL for them
      // may have been live: every such URL is dead now, so delete them again.
      for (const key of await deps.profiles.sweepDueAvatarDeletions()) {
        await deleteReplacedAvatar(deps.objects, key, request.log)
      }
      // Server-minted, never client-chosen: the key carries its owner, and a
      // fresh one per upload means a replaced avatar never overwrites in place.
      const avatarKey = newAvatarKey(aci)
      let upload
      try {
        upload = deps.objects.signedUploadUrl(avatarKey, request.body.contentLength, AVATAR_UPLOAD_URL_TTL_SECONDS)
      } catch (err) {
        if (err instanceof ObjectStoreUnavailableError) return storeUnavailable(request, reply)
        throw err
      }
      // Recorded before the URL leaves the server: every object the store can
      // receive is one a row tracks, until a profile claims it or a sweep or
      // account deletion removes it.
      const issued = await deps.profiles.issueAvatarUpload(aci, avatarKey)
      if (issued.kind === 'not-found') return sendError(request, reply, 404, 'NOT_FOUND', 'account not found')
      if (issued.kind === 'too-many-pending') return sendRateLimited(request, reply, AVATAR_UPLOAD_CLAIM_SECONDS)
      return { avatarKey, uploadUrl: upload.url, uploadHeaders: { 'content-length': upload.headers['content-length'] ?? '' } }
    },
  )
}
