import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { AccountStore } from '../accounts/account-store.js'
import {
  API_PREFIX,
  clientIp,
  envelopeError,
  errorSchema,
  noQuery,
  rateLimitedSchema,
  sendError,
  sendRateLimited,
} from '../server/http.js'
import { pinSchema } from '../accounts/routes.js'
import { normalizeE164 } from './e164.js'
import type { RegistrationSessionStore } from './session-store.js'
import type { VerificationSenderPort } from './verification-sender.js'

// Re-exported so existing importers keep one stable path.
export { API_PREFIX, rateLimitedSchema }

/** What the registration routes need from the composition root. */
export interface RegistrationRouteDeps {
  readonly store: RegistrationSessionStore
  readonly sender: VerificationSenderPort
  /** POST /v1/registration (MSGR-1.4) is registered only when given. */
  readonly accounts?: AccountStore
  /**
   * onRequest hook for POST /v1/registration: the per-IP rate limit
   * (rateLimitHooks().perIp), run before body validation and before any
   * Argon2id work. buildApp always passes it alongside accounts.
   */
  readonly registrationRateLimit?: (request: FastifyRequest, reply: FastifyReply) => Promise<FastifyReply | undefined>
}

const sessionParams = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
} as const

const errorResponses = { 400: errorSchema, 403: errorSchema, 404: errorSchema, 409: errorSchema, 410: errorSchema, 502: errorSchema }

/** Epoch milliseconds: the wire form of nextCodeAt. */
const nextCodeAtSchema = { type: 'integer', minimum: 0 } as const

/**
 * The phone-number registration routes: the MSGR-1.3 sessions
 * (POST /v1/registration/session, POST /v1/registration/session/:id/code,
 * PUT /v1/registration/session/:id/verify) and, when deps.accounts is given,
 * MSGR-1.4's POST /v1/registration. Every body, params and query is
 * schema-validated (unknown keys 400) before a handler runs.
 */
export function registerRegistrationRoutes(app: FastifyInstance, deps: RegistrationRouteDeps): void {
  app.post<{ Body: { number: string } }>(
    `${API_PREFIX}/registration/session`,
    {
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['number'],
          properties: { number: { type: 'string', minLength: 1, maxLength: 32 } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['sessionId', 'nextCodeAt'],
            properties: { sessionId: { type: 'string' }, nextCodeAt: nextCodeAtSchema },
          },
          429: rateLimitedSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      // Throws InvalidNumberError (400 INVALID_NUMBER) before anything is stored.
      const e164 = normalizeE164(request.body.number)
      const result = await deps.store.create(e164, clientIp(request))
      if (result.kind === 'rate-limited') return sendRateLimited(request, reply, result.retryAfter)
      return { sessionId: result.sessionId, nextCodeAt: result.nextCodeAt.getTime() }
    },
  )

  app.post<{ Params: { id: string }, Body: { transport: 'sms' } }>(
    `${API_PREFIX}/registration/session/:id/code`,
    {
      schema: {
        params: sessionParams,
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['transport'],
          properties: { transport: { type: 'string', enum: ['sms'] } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['nextCodeAt'],
            properties: { nextCodeAt: nextCodeAtSchema },
          },
          429: rateLimitedSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.store.requestCode(request.params.id)
      switch (result.kind) {
        case 'not-found':
          return sendError(request, reply, 404, 'SESSION_NOT_FOUND', 'registration session not found or expired')
        case 'burned':
          return sendError(request, reply, 410, 'SESSION_BURNED', 'too many wrong codes; start a new session')
        case 'already-verified':
          return sendError(request, reply, 409, 'SESSION_VERIFIED', 'registration session is already verified')
        case 'rate-limited':
          return sendRateLimited(request, reply, result.retryAfter)
        case 'minted':
          break
      }
      try {
        await deps.sender.send(result.e164, result.code)
      } catch (err) {
        // The sender's error carries a status only; never the number or the code.
        request.log.error({ err }, 'verification code send failed')
        return sendError(request, reply, 502, 'VERIFICATION_SEND_FAILED', 'verification code could not be sent')
      }
      return { nextCodeAt: result.nextCodeAt.getTime() }
    },
  )

  app.put<{ Params: { id: string }, Body: { code: string } }>(
    `${API_PREFIX}/registration/session/:id/verify`,
    {
      schema: {
        params: sessionParams,
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['code'],
          properties: { code: { type: 'string', pattern: '^[0-9]{6}$' } },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['verified'],
            properties: { verified: { type: 'boolean', const: true } },
          },
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const result = await deps.store.verify(request.params.id, request.body.code)
      switch (result.kind) {
        case 'verified':
          return { verified: true }
        case 'incorrect':
          return sendError(request, reply, 403, 'INCORRECT_CODE', 'incorrect verification code')
        case 'not-found':
          return sendError(request, reply, 404, 'SESSION_NOT_FOUND', 'registration session not found or expired')
        case 'burned':
          return sendError(request, reply, 410, 'SESSION_BURNED', 'too many wrong codes; start a new session')
        case 'already-verified':
          return sendError(request, reply, 409, 'SESSION_VERIFIED', 'registration session is already verified')
        case 'no-code':
          return sendError(request, reply, 409, 'NO_CODE_REQUESTED', 'no verification code has been requested')
      }
    },
  )

  if (deps.accounts !== undefined) registerAccountCreation(app, deps.accounts, deps.registrationRateLimit)
}

/** POST /v1/registration's body (MSGR spec wire contract); never rename a field. */
interface RegistrationBody {
  sessionId: string
  identityKey: string
  registrationId: number
  device: { name: string, password: string }
  registrationLock?: { pin: string }
}

/** A 423 body: the global envelope plus a top-level timeRemaining (milliseconds until the lock expires). */
export const registrationLockedSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['error', 'timeRemaining'],
  properties: { error: envelopeError, timeRemaining: { type: 'integer', minimum: 1 } },
} as const

const base64 = '^[A-Za-z0-9+/]*={0,2}$'

/**
 * POST /v1/registration (MSGR-1.4): spend a verified session and become
 * device 1 of the number's account. A registration lock answers 423 with
 * {timeRemaining} (ms) and leaves the session usable for the retry with
 * registrationLock.pin; a spent session is 409.
 */
function registerAccountCreation(
  app: FastifyInstance,
  accounts: AccountStore,
  rateLimit: RegistrationRouteDeps['registrationRateLimit'],
): void {
  app.post<{ Body: RegistrationBody }>(
    `${API_PREFIX}/registration`,
    {
      // onRequest runs before body validation, so even a malformed body spends the IP's budget.
      ...(rateLimit === undefined ? {} : { onRequest: rateLimit }),
      schema: {
        querystring: noQuery,
        body: {
          type: 'object',
          additionalProperties: false,
          required: ['sessionId', 'identityKey', 'registrationId', 'device'],
          properties: {
            sessionId: { type: 'string', format: 'uuid' },
            // A serialized public identity key (33 bytes in libsignal's encoding), base64.
            identityKey: { type: 'string', minLength: 4, maxLength: 128, pattern: base64 },
            // libsignal registration ids are 14-bit and never 0.
            registrationId: { type: 'integer', minimum: 1, maximum: 16383 },
            device: {
              type: 'object',
              additionalProperties: false,
              required: ['name', 'password'],
              properties: {
                name: { type: 'string', maxLength: 256 },
                password: { type: 'string', minLength: 16, maxLength: 256 },
              },
            },
            registrationLock: {
              type: 'object',
              additionalProperties: false,
              required: ['pin'],
              properties: { pin: pinSchema },
            },
          },
        },
        response: {
          200: {
            type: 'object',
            additionalProperties: false,
            required: ['aci', 'deviceId'],
            properties: { aci: { type: 'string', format: 'uuid' }, deviceId: { type: 'integer', minimum: 1 } },
          },
          423: registrationLockedSchema,
          429: rateLimitedSchema,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      const { body } = request
      const identityKey = Buffer.from(body.identityKey, 'base64')
      if (identityKey.length === 0) {
        return sendError(request, reply, 400, 'VALIDATION_FAILED', 'identityKey must not be empty')
      }
      const result = await accounts.register({
        sessionId: body.sessionId,
        identityKey,
        registrationId: body.registrationId,
        deviceName: body.device.name,
        devicePassword: body.device.password,
        ...(body.registrationLock === undefined ? {} : { pin: body.registrationLock.pin }),
      })
      switch (result.kind) {
        case 'registered':
          return { aci: result.aci, deviceId: result.deviceId }
        case 'lock-required':
        case 'lock-wrong-pin':
          // One code for both: a caller learns the number is locked, never whether a PIN was close.
          return reply.status(423).send({
            error: { code: 'REGISTRATION_LOCKED', message: 'this number has a registration lock', requestId: request.id },
            timeRemaining: result.timeRemainingMs,
          })
        case 'not-found':
          return sendError(request, reply, 404, 'SESSION_NOT_FOUND', 'registration session not found or expired')
        case 'burned':
          return sendError(request, reply, 410, 'SESSION_BURNED', 'too many wrong attempts; start a new session')
        case 'not-verified':
          return sendError(request, reply, 403, 'SESSION_NOT_VERIFIED', 'registration session is not verified')
        case 'already-consumed':
          return sendError(request, reply, 409, 'SESSION_CONSUMED', 'registration session has already been used')
      }
    },
  )
}
